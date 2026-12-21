/**
 * 跨进程目录锁原语 —— AUTOMATION_LOCK_PROTOCOL_REDESIGN.md v2.1（方案 F：受约束破坏目录锁）隔离实施。
 *
 * Phase 0 边界：本模块为锁协议原语的独立实现，**不接入任何 Automation 业务调用点**
 * （cronTools.ts / entry.ts / cronRunnerCallback / 注册表与触发锁包装全部保持现状）。
 * 与 §4.3 伪代码的对应关系在各类似行以 L1/L2/P1-P3/GATE/E1/E2/RV/R1/RV2/RS1-RS3/R2/R3/H1/H2/RL0-RL4 标注。
 *
 * 要点：
 * - 唯一授予点 = mkdir 原子仲裁（L2）；holder 发布 = 私有 .session.<uuid>/holder.staged 写入后
 *   link() 到发布名（dst 存在即 EEXIST 且原样，绝不覆盖，I1）；进临界区前 GATE uuid 复验（I8）。
 * - 释放唯一通道 = acquire 返回的进程内令牌（RL0-RL4）：对象引用 + 同步状态机 + uuid 不可变绑定
 *   （分层防线见 §5.4-一.7；模块不提供任何按 lockPath 释放的通道）。
 * - 死 holder 接管 = RV（快照复验）→ R1（rename 移名保全内容）→ RV2（逐字节比对）→
 *   违配即 RESTORE（RS1 link 复原 / RS2 同 inode 确认 / RS3 按名清理自身 reaping）。
 * - holderless 恢复（E2 超龄）= H1 门内清理 + H2 rmdir；一切删除经 §4.5 准入门
 *   （C1 己方 / C2 他人 reaping 仅 pid 判死 / C3 他人 session 仅超龄 / C4 holder 通道穷举：
 *    holder 的 unlink/rename 调用点穷举六处：RL3 release 卸载 / R1 恢复移名 / E2 文件残留迁移 /
 *    gateVerifiedCleanup（stat 同体确认门控，v2.1b）/ releaseLegacyForMigration（pid 归属门控，§4.4）/
 *    removeUnparseableHolder（内容不可解析 + 目录超龄门控，§7 表「holder 坏」行，Phase 1A 补齐）。
 * - FS 原语经 opts.io 可注入（§8.1：worker 端故障注入用；生产路径不传，走真实 fs）。
 *   注入只改变「原语是否成功」，不改变任何协议分支。
 * - 探针语义是经验前提（§5.4-三）：启动断言 fsSupportProbe 落地 §6.2，非 NTFS link 失败 = fail-closed。
 */
import * as fs from 'fs'
import * as path from 'path'
import { randomUUID } from 'crypto'

export const RECOVER_MS_DEFAULT = 5_000
export const RETRY_BUDGET_DEFAULT = 3
export const IO_RETRY_DEFAULT = 3
export const IO_RETRY_DELAY_MS_DEFAULT = 10

/** 控制流代码：有专属协议分支，绝不做瞬态重试 */
const CONTROL_CODES = new Set(['EEXIST', 'ENOENT', 'ENOTEMPTY', 'EISDIR'])

export interface LockIo {
  mkdirSync: (p: string, opts?: { recursive?: boolean }) => void
  writeFileSync: (p: string, data: string) => void
  readFileSync: (p: string) => string
  linkSync: (src: string, dst: string) => void
  unlinkSync: (p: string) => void
  renameSync: (src: string, dst: string) => void
  rmdirSync: (p: string) => void
  statSync: (p: string) => fs.Stats
  rmSync: (p: string, opts: { recursive: boolean; force: boolean }) => void
  readdirSync: (p: string) => string[]
  utimesSync?: (p: string, at: Date, mt: Date) => void
}

const realIo: LockIo = {
  mkdirSync: (p, opts) => void fs.mkdirSync(p, opts),
  writeFileSync: (p, data) => fs.writeFileSync(p, data, 'utf-8'),
  readFileSync: (p) => fs.readFileSync(p, 'utf-8'),
  linkSync: (src, dst) => fs.linkSync(src, dst),
  unlinkSync: (p) => fs.unlinkSync(p),
  renameSync: (src, dst) => fs.renameSync(src, dst),
  rmdirSync: (p) => fs.rmdirSync(p),
  statSync: (p) => fs.statSync(p),
  rmSync: (p, opts) => fs.rmSync(p, opts),
  readdirSync: (p) => fs.readdirSync(p),
  utimesSync: (p, at, mt) => fs.utimesSync(p, at, mt),
}

export interface LockOptions {
  recoverMs?: number
  retryBudget?: number
  ioRetry?: number
  ioRetryDelayMs?: number
  /** 故障注入专用（§8.1 worker 端包装）：缺省 = 真实 fs，生产不得传 */
  io?: Partial<LockIo>
  now?: () => number
  log?: (level: 'INFO' | 'WARN' | 'ERROR' | 'CRITICAL', event: string, fields: Record<string, unknown>) => void
  /** holder-alive INFO 限频窗（§4.6：同 holder 60s 一条；测试可调小） */
  aliveLogIntervalMs?: number
}

export interface LockToken {
  readonly lockPath: string
  readonly uuid: string
  readonly createdAt: number
  /** 仅 release RL1 同步状态机转移；浅拷贝克隆体可绕过本字段（纵深防线失效向量，§5.4-一.7） */
  state: 'live' | 'consumed'
}

export type AcquireResult = { ok: true; token: LockToken; uuid: string; tries: number } | { ok: false; reason: AcquireFailReason; tries: number; uuid: string }
export type AcquireFailReason =
  | 'budget-exhausted'
  | 'self'
  | 'holder-alive'
  | 'fresh-dir'
  | 'gate-fail'
  | 'gate-error'
  | 'holder-unreadable'
  | 'parent-mkdir-error'
  | 'mkdir-error'
  | 'publish-error'
  | 'holder-read-error'
  | 'stat-error'
  | 'r1-error'

export type ReleaseResult = {
  status: 'released' | 'bad-token' | 'noop-consumed' | 'noop-mismatch' | 'noop-missing' | 'noop-read-error' | 'failed'
  dir: 'removed' | 'enotempty-gc' | 'gone' | 'error' | 'not-attempted'
}

export interface HolderSnapshot {
  bytes: string
  pid: number | undefined
}

/** 评估/恢复细步骤的判别结果（§8.1 步骤剧本由这些结果驱动） */
export type StepResult<T extends string> = { step: T; detail?: Record<string, unknown> }

const HOLDER = 'holder'
const sessionName = (uuid: string) => `.session.${uuid}`
const reapingName = (uuid: string) => `holder.reaping.${uuid}`
const REAPING_PREFIX = 'holder.reaping.'
const SESSION_PREFIX = '.session.'

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

export function holderPath(lockPath: string): string {
  return path.join(lockPath, HOLDER)
}

/** 模块内私有（Phase 0 审查 P3-6 收缩导出面）：组合入口创建 token 的唯一途径；测试经 engine.mintToken 使用 */
function mintToken(lockPath: string, uuid: string, now: () => number): LockToken {
  return { lockPath, uuid, createdAt: now(), state: 'live' }
}

/** 每次获取尝试的上下文：uuid 每次获取唯一（fencing 身份），snapshot 由 E1 填充 */
export interface AcquireAttempt {
  lockPath: string
  uuid: string
  snapshot: HolderSnapshot | null
}

function errno(err: unknown): string {
  return (err as NodeJS.ErrnoException)?.code ?? 'UNKNOWN'
}

export function createLockEngine(options: LockOptions = {}) {
  const opts = {
    recoverMs: options.recoverMs ?? RECOVER_MS_DEFAULT,
    retryBudget: options.retryBudget ?? RETRY_BUDGET_DEFAULT,
    ioRetry: options.ioRetry ?? IO_RETRY_DEFAULT,
    ioRetryDelayMs: options.ioRetryDelayMs ?? IO_RETRY_DELAY_MS_DEFAULT,
    aliveLogIntervalMs: options.aliveLogIntervalMs ?? 60_000,
  }
  const io: LockIo = { ...realIo, ...options.io }
  const now = options.now ?? (() => Date.now())
  const log = options.log ?? (() => {})
  const aliveLogAt = new Map<number, number>()

  const sleep = (ms: number) => {
    // 同步等待：Atomics.wait 在三个运行时（node/bun/electron-node）的主线程与 worker 均可用
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  }

  /** 单个 FS 原语的有界重试（IO_RETRY×delay）；控制流代码（EEXIST/ENOENT/…）原样返回不重试 */
  function tryIo(fn: () => void): { ok: true } | { ok: false; code: string } {
    for (let i = 0; ; i++) {
      try {
        fn()
        return { ok: true }
      } catch (err) {
        const code = errno(err)
        if (CONTROL_CODES.has(code) || i >= opts.ioRetry) return { ok: false, code }
        sleep(opts.ioRetryDelayMs)
      }
    }
  }

  /** 读文件并区分 ENOENT / 内容 / 持续不可读；控制代码不重试，其余有界重试 */
  function readOrState(p: string): { kind: 'content'; bytes: string } | { kind: 'enoent' } | { kind: 'unreadable'; code: string } {
    for (let i = 0; ; i++) {
      try {
        return { kind: 'content', bytes: io.readFileSync(p) }
      } catch (err) {
        const code = errno(err)
        if (code === 'ENOENT') return { kind: 'enoent' }
        if (i >= opts.ioRetry) return { kind: 'unreadable', code }
        sleep(opts.ioRetryDelayMs)
      }
    }
  }

  function parseHolder(bytes: string): { pid: number | undefined } {
    try {
      const parsed = JSON.parse(bytes)
      return { pid: typeof parsed?.pid === 'number' ? parsed.pid : undefined }
    } catch {
      return { pid: undefined }
    }
  }

  // ── §4.5 清理准入门（实现为独立 helper，测试逐门断言） ──────────────────────────

  /** 门 C1(a)：己方 session（递归删——协议中唯一允许 rmSync recursive 的位置，RL4 同款）。
   *  P2-1 修复：绝不抛出——瞬态错误有界重试，仍败 → 'failed'（session 残留由 release RL4 复清或
   *  恢复链 C3 老化回收；调用方记 WARN session-residue）。清理目标绑定本次 uuid 的私有路径，非模式匹配。 */
  function gateC1OwnSession(lockPath: string, uuid: string): 'deleted' | 'enoent' | 'failed' {
    const r = tryIo(() => io.rmSync(path.join(lockPath, sessionName(uuid)), { recursive: true, force: false }))
    if (r.ok) return 'deleted'
    if (r.code === 'ENOENT') return 'enoent'
    // N-1 口径收口：残留事件由本 helper 统一发射，全部调用分支（GATE 各侧/RL4）自动覆盖
    log('WARN', 'cron-lock.session-residue', { lockPath, uuid, phase: 'c1a' })
    return 'failed'
  }

  /** 门 C1(b)：己方 reaping（RV2 已逐字节比对 === 快照，内容 pid 判死） */
  function gateC1OwnReaping(lockPath: string, uuid: string): 'deleted' | 'enoent' {
    try {
      io.unlinkSync(path.join(lockPath, reapingName(uuid)))
      return 'deleted'
    } catch (err) {
      if (errno(err) === 'ENOENT') return 'enoent'
      throw err
    }
  }

  /** 门 C2：他人 reaping 仅「内容可读 且 pid 判死」可删；活 pid / 不可读（含撕裂/半写）一律跳过 */
  function gateC2OthersReaping(lockPath: string, entry: string): 'deleted' | 'kept-alive' | 'kept-unreadable' | 'enoent' {
    const p = path.join(lockPath, entry)
    const r = readOrState(p)
    if (r.kind === 'enoent') return 'enoent'
    if (r.kind === 'unreadable') return 'kept-unreadable'
    const { pid } = parseHolder(r.bytes)
    if (pid === undefined) return 'kept-unreadable'
    if (isPidAlive(pid)) return 'kept-alive'
    const d = tryIo(() => io.unlinkSync(p))
    return d.ok ? 'deleted' : 'kept-unreadable'
  }

  /** 门 C3：他人 session 仅「mtime 年龄 > RECOVER_MS」可删（in-flight 获取者永不被击落） */
  function gateC3OthersSession(lockPath: string, entry: string): 'deleted' | 'kept-fresh' | 'enoent' {
    const p = path.join(lockPath, entry)
    let st: fs.Stats
    try {
      st = io.statSync(p)
    } catch (err) {
      if (errno(err) === 'ENOENT') return 'enoent'
      return 'kept-fresh'
    }
    if (now() - st.mtimeMs <= opts.recoverMs) return 'kept-fresh'
    const d = tryIo(() => io.rmSync(p, { recursive: true, force: true }))
    return d.ok ? 'deleted' : 'kept-fresh'
  }

  /** R2/H1 共用的门内枚举清理；ownUuid 的条目由调用方按 C1 处理，此处只碰他人条目 */
  function cleanOthersByGates(lockPath: string, ownUuid: string | null): Record<string, string> {
    const actions: Record<string, string> = {}
    let entries: string[]
    try {
      entries = io.readdirSync(lockPath)
    } catch {
      return actions
    }
    for (const entry of entries) {
      if (entry === HOLDER) continue
      if (entry.startsWith(REAPING_PREFIX)) {
        const owner = entry.slice(REAPING_PREFIX.length)
        if (ownUuid !== null && owner === ownUuid) continue
        actions[entry] = gateC2OthersReaping(lockPath, entry)
      } else if (entry.startsWith(SESSION_PREFIX)) {
        const owner = entry.slice(SESSION_PREFIX.length)
        if (ownUuid !== null && owner === ownUuid) continue
        actions[entry] = gateC3OthersSession(lockPath, entry)
      }
      // 其余模式外条目（§4.1 非法残留）不在恢复链删除范围：如实留存，由观测发现
    }
    return actions
  }

  // ── 细粒度步骤（§8.1：worker 剧本逐步调用；组合入口 = 这些步骤的忠实编排） ────────────

  function beginAcquire(lockPath: string): AcquireAttempt {
    return { lockPath, uuid: randomUUID(), snapshot: null }
  }

  /** L1+L2：父目录保底 + mkdir 原子仲裁。'created' 是 PUBLISH 的唯一合法入口（P0 前置约束） */
  function tryCreate(ctx: AcquireAttempt): 'created' | 'exists' | 'error' {
    const l1 = tryIo(() => io.mkdirSync(path.dirname(ctx.lockPath), { recursive: true }))
    if (!l1.ok) return 'error'
    const l2 = tryIo(() => io.mkdirSync(ctx.lockPath))
    if (l2.ok) return 'created'
    if (l2.code === 'EEXIST') return 'exists'
    return 'error'
  }

  /** P1：私有 session 子目录；ENOENT/EEXIST = 实例已被合法替换/恢复，回循环 */
  function p1CreateSession(ctx: AcquireAttempt): 'ok' | 'continue' | 'error' {
    const r = tryIo(() => io.mkdirSync(path.join(ctx.lockPath, sessionName(ctx.uuid))))
    if (r.ok) return 'ok'
    if (r.code === 'ENOENT' || r.code === 'EEXIST') return 'continue'
    return 'error'
  }

  /** P2：staged 写入私有路径；ENOENT = 实例已被替换（IH-1/IH-2 结构性关闭点） */
  function p2WriteStaged(ctx: AcquireAttempt): 'ok' | 'continue' | 'error' {
    const staged = path.join(ctx.lockPath, sessionName(ctx.uuid), 'holder.staged')
    const r = tryIo(() => io.writeFileSync(staged, JSON.stringify({ pid: process.pid, uuid: ctx.uuid, acquiredAt: new Date(now()).toISOString() })))
    if (r.ok) return 'ok'
    if (r.code === 'ENOENT') return 'continue'
    return 'error'
  }

  /** P3：link 发布（EEXIST = 防御性放弃本轮：目标目录已非我所建） */
  function p3LinkHolder(ctx: AcquireAttempt): 'ok' | 'continue' | 'error' {
    const r = tryIo(() => io.linkSync(path.join(ctx.lockPath, sessionName(ctx.uuid), 'holder.staged'), holderPath(ctx.lockPath)))
    if (r.ok) return 'ok'
    if (r.code === 'EEXIST') return 'continue'
    return 'error'
  }

  /** GATE（v2.1b 修订，修复审查 P2-1/P2-2）：CS 入口 uuid 复验（必选）+ 所有权收口。
   *  本函数不抛出；acquire 在 holder 发布后的全部出口由此收口：
   *  - pass：uuid 匹配，session 已清（或 session-residue 残留已声明，WARN）。
   *  - fail：发布名已是他人 uuid（不触他人 holder）或 holder 已被移名（ENOENT）；己方 session 尽力清理。
   *  - fail-cleaned：读失败分支经 stat 同体确认（holder 与本 session staged 同 inode，RS2 先例）证实
   *    是本 acquire 发布的 holder → 卸载（RL3 同款对己卸载）+ session 清理 → 盘面零残留。
   *  - fail-residue：同体确认成立但卸载失败（ERROR gate-residue）→ 幻影 holder，自愈边界=本进程
   *    退出（§10-4 同族），如实声明不伪装成无副作用失败。
   *  同体确认失败（staged 缺失/ino 不等/统计异常）→ 禁删（C2「不可读即删禁止」同款安全取舍）→ fail。 */
  function gate(ctx: AcquireAttempt): 'pass' | 'pass-session-residue' | 'fail' | 'fail-cleaned' | 'fail-residue' {
    const r = readOrState(holderPath(ctx.lockPath))
    if (r.kind === 'content') {
      let parsedUuid: unknown
      try {
        parsedUuid = JSON.parse(r.bytes)?.uuid
      } catch {}
      if (parsedUuid === ctx.uuid) {
        const c = gateC1OwnSession(ctx.lockPath, ctx.uuid)
        if (c === 'failed') return 'pass-session-residue' // 所有权完整；残留事件已由 C1a 统一发射，清理由 RL4 复清或 C3 老化回收
        return 'pass'
      }
      // 发布名已是他人 uuid：他人 holder 不触碰；己方 session 尽力清理
      log('WARN', 'cron-lock.gate-fail', { lockPath: ctx.lockPath, uuid: ctx.uuid })
      gateC1OwnSession(ctx.lockPath, ctx.uuid)
      return 'fail'
    }
    // P2-2 修复：holder 缺失/不可读 ≠「无可释放物」。P3 link 成功 ⇒ holder 与本 session 的 staged 同
    // inode（硬链接定义）。经 stat 同体确认归属后安全收口，禁止盲删。
    const verdict = gateVerifiedCleanup(ctx)
    if (verdict === 'cleaned' || verdict === 'gone') {
      log('WARN', 'cron-lock.gate-fail', { lockPath: ctx.lockPath, uuid: ctx.uuid, kind: r.kind, cleaned: verdict === 'cleaned' })
      return 'fail-cleaned'
    }
    if (verdict === 'residue') {
      log('ERROR', 'cron-lock.gate-residue', { lockPath: ctx.lockPath, uuid: ctx.uuid, kind: r.kind })
      log('WARN', 'cron-lock.gate-fail', { lockPath: ctx.lockPath, uuid: ctx.uuid, kind: r.kind, residue: true })
      return 'fail-residue' // 幻影 holder：阻断他人至本进程退出（§10-4 同族），如实声明
    }
    log('WARN', 'cron-lock.gate-fail', { lockPath: ctx.lockPath, uuid: ctx.uuid, kind: r.kind, ownership: 'unverifiable' })
    return 'fail' // 同体关系未证实：禁删（他人 holder 可能），放弃持有意图
  }

  /** GATE 收口 helper（P2-2）：按「stat 同体确认」判定发布名 holder 是否属于本次 acquire，是则卸载。
   *  返回：cleaned=holder 已卸载（session 清理结果经 session-residue 事件独立报告，N-1 口径）；gone=holder 已被移名（无可释放物成立）；residue=确属本次但
   *  卸载失败（幻影残留）；not-ours=归属未证实（禁删）。任何分支都不抛出。 */
  function gateVerifiedCleanup(ctx: AcquireAttempt): 'cleaned' | 'gone' | 'residue' | 'not-ours' {
    let holderSt: fs.Stats
    try {
      holderSt = io.statSync(holderPath(ctx.lockPath))
    } catch (err) {
      if (errno(err) === 'ENOENT') {
        gateC1OwnSession(ctx.lockPath, ctx.uuid) // holder 已被他人移名（如竞态恢复者 R1），session 尽力清理
        return 'gone'
      }
      gateC1OwnSession(ctx.lockPath, ctx.uuid)
      return 'not-ours'
    }
    let stagedSt: fs.Stats
    try {
      stagedSt = io.statSync(path.join(ctx.lockPath, sessionName(ctx.uuid), 'holder.staged'))
    } catch {
      // staged 缺失（如被 C3 老化清理）：同体证据已失，禁删
      gateC1OwnSession(ctx.lockPath, ctx.uuid)
      return 'not-ours'
    }
    if (holderSt.ino !== stagedSt.ino || holderSt.dev !== stagedSt.dev) {
      // 发布名已是他人 holder（同体不成立）：禁删
      gateC1OwnSession(ctx.lockPath, ctx.uuid)
      return 'not-ours'
    }
    // 同体确认成立：确属本 acquire 发布的 holder → 卸载（对己，RL3 同款）
    const u = tryIo(() => io.unlinkSync(holderPath(ctx.lockPath)))
    const session = gateC1OwnSession(ctx.lockPath, ctx.uuid)
    if (!u.ok && u.code !== 'ENOENT') return 'residue'
    return 'cleaned'
  }

  /** E1：读 holder 分类（self / alive / dead+快照 / 缺失不可解析→E2 / 持续不可读） */
  function e1EvaluateHolder(ctx: AcquireAttempt): 'self' | 'alive' | 'dead' | 'to-e2' | 'unreadable' {
    const r = readOrState(holderPath(ctx.lockPath))
    if (r.kind === 'enoent') return 'to-e2'
    // POSIX reports ENOTDIR when a pre-directory-protocol lock file occupies lockPath.
    if (r.kind === 'unreadable') return r.code === 'ENOTDIR' ? 'to-e2' : 'unreadable'
    const { pid } = parseHolder(r.bytes)
    ctx.snapshot = { bytes: r.bytes, pid }
    if (pid === undefined) return 'to-e2'
    if (pid === process.pid) return 'self'
    if (isPidAlive(pid)) {
      const last = aliveLogAt.get(pid) ?? -Infinity
      if (now() - last >= opts.aliveLogIntervalMs) {
        aliveLogAt.set(pid, now())
        log('INFO', 'cron-lock.holder-alive', { lockPath: ctx.lockPath, pid, ageMs: now() - (parseAcquiredAt(r.bytes) ?? now()) })
      }
      return 'alive'
    }
    return 'dead'
  }

  function parseAcquiredAt(bytes: string): number | undefined {
    try {
      const iso = JSON.parse(bytes)?.acquiredAt
      return typeof iso === 'string' ? Date.parse(iso) : undefined
    } catch {
      return undefined
    }
  }

  /** E2：holder 缺失时的目录分类（文件残留迁移 / 新鲜 fail-safe / 超龄→holderless 恢复） */
  function e2EvaluateDir(ctx: AcquireAttempt): 'file-residue' | 'fresh' | 'holderless' | 'error' {
    let st: fs.Stats
    try {
      st = io.statSync(ctx.lockPath)
    } catch (err) {
      return errno(err) === 'ENOENT' ? 'holderless' : 'error'
    }
    if (st.isFile()) return 'file-residue'
    return now() - st.mtimeMs < opts.recoverMs ? 'fresh' : 'holderless'
  }

  /** E2 文件残留迁移（门 C4(c)：B1 之前文件锁残留，非本协议 holder） */
  function unlinkFileResidue(ctx: AcquireAttempt): boolean {
    return tryIo(() => io.unlinkSync(ctx.lockPath)).ok
  }

  /** RV：前置复验（字节相等 + pid 仍判死才允许 R1） */
  function recoverVerify(ctx: AcquireAttempt): 'match' | 'changed' | 'gone' | 'revived' | 'unreadable' {
    if (!ctx.snapshot) return 'changed'
    const r = readOrState(holderPath(ctx.lockPath))
    if (r.kind === 'enoent') return 'gone'
    if (r.kind === 'unreadable') return 'unreadable'
    if (r.bytes !== ctx.snapshot.bytes) return 'changed'
    const { pid } = parseHolder(r.bytes)
    return pid !== undefined && !isPidAlive(pid) ? 'match' : 'revived'
  }

  /** R1：移名保全（holder 的三个合法移除通道之二——门 C4(b)；内容不丢失，可比对可复原） */
  function recoverRename(ctx: AcquireAttempt): 'ok' | 'gone' | 'error' {
    const r = tryIo(() => io.renameSync(holderPath(ctx.lockPath), path.join(ctx.lockPath, reapingName(ctx.uuid))))
    if (r.ok) return 'ok'
    return r.code === 'ENOENT' ? 'gone' : 'error'
  }

  /** RV2：后验逐字节比对（撕裂读=比对失败→按「状态已变」安全处理→RESTORE 复原） */
  function recoverPostVerify(ctx: AcquireAttempt): 'match' | 'mismatch' | 'gone' {
    if (!ctx.snapshot) return 'mismatch'
    const r = readOrState(path.join(ctx.lockPath, reapingName(ctx.uuid)))
    if (r.kind === 'enoent') {
      log('WARN', 'cron-lock.reaping-gone', { lockPath: ctx.lockPath, uuid: ctx.uuid })
      return 'gone'
    }
    // 内容不可读也归入 mismatch（比对失败总则）：RESTORE 是对「RV 已验证 == 快照之物」的安全复原
    return r.kind === 'content' && r.bytes === ctx.snapshot.bytes ? 'match' : 'mismatch'
  }

  /** RS1：link 复原（EEXIST = 他人已在发布名发布——保留 reaping 不删，交恢复链按门 C2 处置） */
  function restoreLink(ctx: AcquireAttempt): 'ok' | 'eexist' | 'error' {
    const r = tryIo(() => io.linkSync(path.join(ctx.lockPath, reapingName(ctx.uuid)), holderPath(ctx.lockPath)))
    if (r.ok) return 'ok'
    if (r.code === 'EEXIST') {
      log('CRITICAL', 'cron-lock.race-restored', { lockPath: ctx.lockPath, uuid: ctx.uuid, phase: 'rs1-eexist' })
      return 'eexist'
    }
    log('CRITICAL', 'cron-lock.restore-residue', { lockPath: ctx.lockPath, uuid: ctx.uuid, phase: 'rs1' })
    return 'error'
  }

  /** RS2：RV3 同体确认（廉价 belt：link 成功即同 inode；非 NTFS 上 link 本就 EPERM fail-closed） */
  function restoreConfirm(ctx: AcquireAttempt): 'same' | 'differ' {
    try {
      const a = io.statSync(holderPath(ctx.lockPath))
      const b = io.statSync(path.join(ctx.lockPath, reapingName(ctx.uuid)))
      const same = a.ino === b.ino && a.dev === b.dev
      if (!same) log('CRITICAL', 'cron-lock.restore-residue', { lockPath: ctx.lockPath, uuid: ctx.uuid, phase: 'rv3' })
      return same ? 'same' : 'differ'
    } catch {
      log('CRITICAL', 'cron-lock.restore-residue', { lockPath: ctx.lockPath, uuid: ctx.uuid, phase: 'rv3' })
      return 'differ'
    }
  }

  /** RS3：按名清理自身 reaping（门 C1(c)：绑定本次自建唯一名字，非模式匹配） */
  function restoreCleanup(ctx: AcquireAttempt): 'ok' | 'enoent' | 'error' {
    const r = tryIo(() => io.unlinkSync(path.join(ctx.lockPath, reapingName(ctx.uuid))))
    if (r.ok) {
      log('CRITICAL', 'cron-lock.race-restored', { lockPath: ctx.lockPath, uuid: ctx.uuid, phase: 'restored' })
      return 'ok'
    }
    if (r.code === 'ENOENT') {
      log('WARN', 'cron-lock.reaping-gone', { lockPath: ctx.lockPath, uuid: ctx.uuid })
      return 'enoent'
    }
    log('CRITICAL', 'cron-lock.restore-residue', { lockPath: ctx.lockPath, uuid: ctx.uuid, phase: 'cleanup' })
    return 'error'
  }

  /** R2：门内清理（own reaping C1b + 他人 C2/C3）；全部 ENOENT 容忍 */
  function recoverCleanup(ctx: AcquireAttempt): Record<string, string> {
    const actions: Record<string, string> = {}
    try {
      actions[`reaping:${ctx.uuid}`] = gateC1OwnReaping(ctx.lockPath, ctx.uuid)
    } catch (err) {
      actions[`reaping:${ctx.uuid}`] = `error:${errno(err)}`
    }
    return { ...actions, ...cleanOthersByGates(ctx.lockPath, ctx.uuid) }
  }

  /** R3/H2：rmdir 只作用于空目录（ENOTEMPTY = 期间出现了 holder / 阻塞条目，回循环） */
  function rmdirLockPath(ctx: AcquireAttempt): 'ok' | 'enotempty' | 'enoent' | 'error' {
    const r = tryIo(() => io.rmdirSync(ctx.lockPath))
    if (r.ok) return 'ok'
    if (r.code === 'ENOTEMPTY') return 'enotempty'
    if (r.code === 'ENOENT') return 'enoent'
    return 'error'
  }

  /** H1：holderless 门内清理（无「自己」条目；最坏后果 = 某超龄获取者 ENOENT 放弃，永不双持） */
  function holderlessCleanup(ctx: AcquireAttempt): Record<string, string> {
    return cleanOthersByGates(ctx.lockPath, null)
  }

  /** 损坏 holder 迁移清理（C4 通道(d)，设计 §7 表「holder 缺失/坏 + 目录老」行的实现补齐，Phase 1A）：
   *  仅当 holder 内容可读但 pid 不可解析（非协议产物/损坏字节——B1 与新协议 holder 均必有 pid）时移除；
   *  目录超龄（RECOVER_MS）已由 E2 判定——发布窗口 µs 级，超龄目录内不存在写一半的 holder（撕裂不可能）。
   *  unlink 只删名字：holder 与 staged 硬链接同体时 staged 名下数据不受影响（RS3 同款语义）。 */
  function removeUnparseableHolder(ctx: AcquireAttempt): 'removed' | 'kept' | 'gone' {
    const r = readOrState(holderPath(ctx.lockPath))
    if (r.kind === 'enoent') return 'gone'
    if (r.kind === 'unreadable') return 'kept' // 不可读禁删（C2 同款取舍）
    const { pid } = parseHolder(r.bytes)
    if (pid !== undefined) return 'kept' // 可解析 = 协议 holder，不经此通道删除
    const u = tryIo(() => io.unlinkSync(holderPath(ctx.lockPath)))
    return u.ok ? 'removed' : 'kept'
  }

  // ── 组合入口：acquire（§4.3 状态机忠实编排） ─────────────────────────────────────

  function acquire(lockPath: string): AcquireResult {
    const ctx = beginAcquire(lockPath)
    for (let tries = 1; tries <= opts.retryBudget; tries++) {
      const branch = tryCreate(ctx)
      if (branch === 'error') return { ok: false, reason: 'mkdir-error', tries, uuid: ctx.uuid }
      if (branch === 'created') {
        // PUBLISH（唯一入口 = 本轮 L2 created；P0 前置约束由控制流保证）
        const p1 = p1CreateSession(ctx)
        if (p1 === 'continue') continue
        if (p1 === 'error') return { ok: false, reason: 'publish-error', tries, uuid: ctx.uuid }
        const p2 = p2WriteStaged(ctx)
        if (p2 === 'continue') continue
        if (p2 === 'error') return { ok: false, reason: 'publish-error', tries, uuid: ctx.uuid }
        const p3 = p3LinkHolder(ctx)
        if (p3 === 'continue') continue
        if (p3 === 'error') return { ok: false, reason: 'publish-error', tries, uuid: ctx.uuid }
        // GATE（必选；v2.1b：gate 不抛出，此处 belt 防御纵深——意外异常经同体确认收口，绝不遗留无主 holder）
        let g: ReturnType<typeof gate>
        try {
          g = gate(ctx)
        } catch (err) {
          log('ERROR', 'cron-lock.gate-residue', { lockPath, uuid: ctx.uuid, phase: 'unexpected', message: String((err as Error)?.message ?? err).slice(0, 120) })
          try {
            gateVerifiedCleanup(ctx)
          } catch {
            // 收口尽力而为：残留由恢复链按本 pid 判死回收（§10-4 同族）
          }
          return { ok: false, reason: 'gate-error', tries, uuid: ctx.uuid }
        }
        if (g === 'pass' || g === 'pass-session-residue') return { ok: true, token: mintToken(lockPath, ctx.uuid, now), uuid: ctx.uuid, tries }
        return { ok: false, reason: 'gate-fail', tries, uuid: ctx.uuid }
      }
      // EVALUATE
      const e1 = e1EvaluateHolder(ctx)
      if (e1 === 'self') return { ok: false, reason: 'self', tries, uuid: ctx.uuid }
      if (e1 === 'alive') return { ok: false, reason: 'holder-alive', tries, uuid: ctx.uuid }
      if (e1 === 'unreadable') return { ok: false, reason: 'holder-unreadable', tries, uuid: ctx.uuid }
      if (e1 === 'dead') {
        // RECOVER_DEAD（携带快照）
        const rv = recoverVerify(ctx)
        if (rv !== 'match') continue // changed/gone/revived/unreadable → 回 EVALUATE 重评
        const r1 = recoverRename(ctx)
        if (r1 === 'gone') continue
        if (r1 === 'error') return { ok: false, reason: 'r1-error', tries, uuid: ctx.uuid }
        const rv2 = recoverPostVerify(ctx)
        if (rv2 === 'gone') continue // 事件（WARN reaping-gone）由细步骤发射
        if (rv2 === 'mismatch') {
          // RESTORE（v2.1 P2-1：复原 + 同体确认 + 按名清理自身 reaping）——事件由细步骤发射
          const rs1 = restoreLink(ctx)
          if (rs1 !== 'ok') continue // eexist/error：保留 reaping 不删，中止本轮接管
          if (restoreConfirm(ctx) !== 'same') continue // 同体关系未证实，保留 reaping 不删
          const rs3 = restoreCleanup(ctx)
          void rs3 // ok/enoent/error 的 §4.6 事件均由细步骤发射；error 楔死边界如实披露（§10-6）
          continue
        }
        // RV2 match：证据链闭合 → R2 门内清理 → R3
        recoverCleanup(ctx)
        rmdirLockPath(ctx)
        continue // R3 后回 L2 mkdir 竞争（互斥仲裁点）
      }
      // holder 缺失/不可解析 → E2
      const e2 = e2EvaluateDir(ctx)
      if (e2 === 'file-residue') {
        unlinkFileResidue(ctx)
        continue
      }
      if (e2 === 'fresh') return { ok: false, reason: 'fresh-dir', tries, uuid: ctx.uuid }
      if (e2 === 'error') return { ok: false, reason: 'stat-error', tries, uuid: ctx.uuid }
      // RECOVER_HOLDERLESS（§7 表「holder 缺失/坏 + 目录老」：坏 holder 经通道(d)迁移清理后重建）
      holderlessCleanup(ctx)
      removeUnparseableHolder(ctx)
      rmdirLockPath(ctx)
      continue
    }
    log('WARN', 'cron-lock.acquire-exhausted', { lockPath, tries: opts.retryBudget })
    return { ok: false, reason: 'budget-exhausted', tries: opts.retryBudget, uuid: ctx.uuid }
  }

  // ── 组合入口：release（§4.3 RL0-RL4；唯一释放通道，无 lockPath 版本） ────────────────

  function release(token: LockToken): ReleaseResult {
    // RL0：伪 token 不触达文件
    if (token === null || typeof token !== 'object' || typeof token.lockPath !== 'string' || typeof token.uuid !== 'string' || (token.state !== 'live' && token.state !== 'consumed')) {
      log('ERROR', 'cron-lock.release-badtoken', {})
      return { status: 'bad-token', dir: 'not-attempted' }
    }
    // RL1：同步状态机（无 await，消费后一切后续调用停在此处）
    if (token.state === 'consumed') return { status: 'noop-consumed', dir: 'not-attempted' }
    token.state = 'consumed'
    // RL2：盘面 uuid 复读（唯一独立普遍防线，§5.4-一.7）；ENOENT 有界重试（等竞态 RESTORE 在位复原）
    let verified = false
    for (let i = 0; i <= opts.ioRetry; i++) {
      const r = readOrState(holderPath(token.lockPath))
      if (r.kind === 'content') {
        const diskUuid = (() => {
          try {
            return JSON.parse(r.bytes)?.uuid
          } catch {
            return undefined
          }
        })()
        if (diskUuid === token.uuid) {
          verified = true
          break
        }
        log('WARN', 'cron-lock.release-noop', { lockPath: token.lockPath, uuid: token.uuid, cause: 'mismatch' })
        return { status: 'noop-mismatch', dir: 'not-attempted' }
      }
      if (r.kind === 'unreadable') {
        log('WARN', 'cron-lock.release-noop', { lockPath: token.lockPath, uuid: token.uuid, cause: 'unreadable' })
        return { status: 'noop-read-error', dir: 'not-attempted' }
      }
      sleep(opts.ioRetryDelayMs)
    }
    if (!verified) {
      log('WARN', 'cron-lock.release-noop', { lockPath: token.lockPath, uuid: token.uuid, cause: 'missing' })
      return { status: 'noop-missing', dir: 'not-attempted' }
    }
    // RL3：卸载 holder（门 C4(a)）
    const u = tryIo(() => io.unlinkSync(holderPath(token.lockPath)))
    if (!u.ok) {
      if (u.code === 'ENOENT') {
        // RL2→RL3 µs 窗：holder 被竞态恢复者移名。有界重试等在位复原；仍缺 → WARN 放弃
        // （幻影 holder 残余，自愈边界 = 内容 pid 所在进程退出，§10-4）
        let restored: 'ours' | 'theirs' | 'none' = 'none'
        for (let i = 0; i < opts.ioRetry; i++) {
          sleep(opts.ioRetryDelayMs)
          const r = readOrState(holderPath(token.lockPath))
          if (r.kind === 'content') {
            let diskUuid: unknown
            try {
              diskUuid = JSON.parse(r.bytes)?.uuid
            } catch {}
            restored = diskUuid === token.uuid ? 'ours' : 'theirs'
            break
          }
        }
        if (restored !== 'ours') {
          log('WARN', 'cron-lock.release-noop', { lockPath: token.lockPath, uuid: token.uuid, cause: restored === 'theirs' ? 'mismatch' : 'missing' })
          return { status: restored === 'theirs' ? 'noop-mismatch' : 'noop-missing', dir: 'not-attempted' }
        }
        const u2 = tryIo(() => io.unlinkSync(holderPath(token.lockPath)))
        if (!u2.ok) {
          log('ERROR', 'cron-lock.release-failed', { lockPath: token.lockPath })
          return { status: 'failed', dir: 'not-attempted' }
        }
      } else {
        // 其他错：tryIo 已完成有界重试。token 已 consumed（重试释放 = RL1 no-op）；
        // holder 残留交 RECOVER_DEAD 主链在 pid 判死后回收（§10-7）
        log('ERROR', 'cron-lock.release-failed', { lockPath: token.lockPath })
        return { status: 'failed', dir: 'not-attempted' }
      }
    } else {
      // 卸载确认（注入 wrapper 假成功 / 异常介质下不静默放行）
      const chk = readOrState(holderPath(token.lockPath))
      if (chk.kind === 'content') {
        log('ERROR', 'cron-lock.release-failed', { lockPath: token.lockPath, cause: 'unlink-ack-still-present' })
        return { status: 'failed', dir: 'not-attempted' }
      }
    }
    // RL4：目录清理（rmSync 限自有 session 路径 + rmdir；ENOTEMPTY 留给恢复 GC）
    let dir: ReleaseResult['dir']
    try {
      gateC1OwnSession(token.lockPath, token.uuid)
    } catch {
      // session 清理失败不阻断持有权终止
    }
    const rd = tryIo(() => io.rmdirSync(token.lockPath))
    if (rd.ok) dir = 'removed'
    else if (rd.code === 'ENOTEMPTY') dir = 'enotempty-gc'
    else if (rd.code === 'ENOENT') dir = 'gone'
    else dir = 'error'
    return { status: 'released', dir }
  }

  /** §4.4 迁移专用内部方法：B1 遗留 holder（无 uuid）且 pid 归属本进程时的一次性释放通道。
   *  不对上层暴露为 release；非本进程 pid 一律拒绝（与 RL2 同等强度：绝不删他人 holder）。 */
  function releaseLegacyForMigration(lockPath: string): 'released' | 'not-mine' | 'missing' | 'failed' {
    const r = readOrState(holderPath(lockPath))
    if (r.kind === 'enoent') return 'missing'
    if (r.kind === 'unreadable') return 'failed'
    let parsed: { pid?: number; uuid?: string }
    try {
      parsed = JSON.parse(r.bytes)
    } catch {
      return 'failed'
    }
    if (parsed?.uuid !== undefined) return 'failed' // 新 schema 不是遗留锁
    if (parsed?.pid !== process.pid) return 'not-mine'
    const u = tryIo(() => io.unlinkSync(holderPath(lockPath)))
    if (!u.ok) return 'failed'
    const d = tryIo(() => io.rmdirSync(lockPath))
    void d
    return 'released'
  }

  return {
    opts,
    beginAcquire,
    tryCreate,
    p1CreateSession,
    p2WriteStaged,
    p3LinkHolder,
    gate,
    gateVerifiedCleanup,
    e1EvaluateHolder,
    e2EvaluateDir,
    unlinkFileResidue,
    recoverVerify,
    recoverRename,
    recoverPostVerify,
    restoreLink,
    restoreConfirm,
    restoreCleanup,
    recoverCleanup,
    holderlessCleanup,
    removeUnparseableHolder,
    rmdirLockPath,
    gateC1OwnSession,
    gateC1OwnReaping,
    gateC2OthersReaping,
    gateC3OthersSession,
    acquire,
    release,
    releaseLegacyForMigration,
    mintToken: (lockPath: string, uuid: string) => mintToken(lockPath, uuid, now),
  }
}

export type LockEngine = ReturnType<typeof createLockEngine>

// ── §6.2 启动断言（T14 顺序语义矩阵的运行时自检） ────────────────────────────────────

export interface FsProbeResult {
  runtime: { node: string; electron: string | null; platform: string; execPath: string }
  checks: Record<string, string>
  /** 协议必需语义（mkdir-EEXIST / rmdir-ENOTEMPTY / link 创建与不覆盖 / 同 inode / unlink 拒绝目录）全过 = true */
  ok: boolean
}

/** 对 parentDir 做一次性探针自检（临时目录内进行，结束后清理）；非 NTFS / 异常介质上 ok=false → 调用方禁用写路径 */
export function fsSupportProbe(parentDir: string): FsProbeResult {
  const runtime = { node: process.version, electron: (process.versions as Record<string, string | undefined>).electron ?? null, platform: `${process.platform}`, execPath: process.execPath }
  const checks: Record<string, string> = {}
  fs.mkdirSync(parentDir, { recursive: true })
  const dir = path.join(parentDir, `.lockprobe-${randomUUID()}`)
  const clean = () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {}
  }
  try {
    fs.mkdirSync(dir)
    // mkdir 已存在 → EEXIST（授予点）
    try {
      fs.mkdirSync(dir)
      checks.mkdirEexist = 'FAIL:no-error'
    } catch (err) {
      checks.mkdirEexist = errno(err) === 'EEXIST' ? 'ok' : `FAIL:${errno(err)}`
    }
    // rmdir 非空 → ENOTEMPTY；rmdir 空 → OK
    const sub = path.join(dir, 'd')
    fs.mkdirSync(sub)
    fs.writeFileSync(path.join(sub, 'f'), 'x')
    try {
      fs.rmdirSync(sub)
      checks.rmdirNonEmpty = 'FAIL:no-error'
    } catch (err) {
      checks.rmdirNonEmpty = errno(err) === 'ENOTEMPTY' ? 'ok' : `FAIL:${errno(err)}`
    }
    fs.unlinkSync(path.join(sub, 'f'))
    fs.rmdirSync(sub)
    checks.rmdirEmpty = 'ok'
    // unlink 目录 → 必须失败（EPERM/EISDIR）
    const d2 = path.join(dir, 'd2')
    fs.mkdirSync(d2)
    try {
      fs.unlinkSync(d2)
      checks.unlinkDirRefused = 'FAIL:no-error'
    } catch (err) {
      checks.unlinkDirRefused = ['EPERM', 'EISDIR'].includes(errno(err)) ? 'ok' : `FAIL:${errno(err)}`
    }
    fs.rmdirSync(d2)
    // link 创建 + 同 inode + link 已存在 → EEXIST 且目标原样
    const src = path.join(dir, 'src')
    const dst = path.join(dir, 'dst')
    fs.writeFileSync(src, 'PROBE')
    try {
      fs.linkSync(src, dst)
      checks.linkCreate = 'ok'
      const a = fs.statSync(src)
      const b = fs.statSync(dst)
      checks.linkSameInode = a.ino === b.ino && a.dev === b.dev ? 'ok' : 'FAIL:ino-mismatch'
      fs.writeFileSync(path.join(dir, 'other'), 'OTHER')
      try {
        fs.linkSync(path.join(dir, 'other'), dst)
        checks.linkOntoExisting = 'FAIL:no-error'
      } catch (err) {
        checks.linkOntoExisting = errno(err) === 'EEXIST' && fs.readFileSync(dst, 'utf-8') === 'PROBE' ? 'ok' : `FAIL:${errno(err)}`
      }
    } catch (err) {
      checks.linkCreate = `FAIL:${errno(err)}`
      checks.linkSameInode = 'FAIL:link-failed'
      checks.linkOntoExisting = 'FAIL:link-failed'
    }
    // rename 记录项：文件→不存在 / 文件→已存在（协议禁用，仅记录介质语义）
    const m1 = path.join(dir, 'm1')
    fs.writeFileSync(m1, 'A')
    try {
      fs.renameSync(m1, path.join(dir, 'm2'))
      checks.renameToAbsent = 'ok'
    } catch (err) {
      checks.renameToAbsent = `FAIL:${errno(err)}`
    }
    const m3 = path.join(dir, 'm3')
    fs.writeFileSync(m3, 'OLD')
    const m4 = path.join(dir, 'm4')
    fs.writeFileSync(m4, 'NEW')
    try {
      fs.renameSync(m4, m3)
      checks.renameOntoExisting = fs.readFileSync(m3, 'utf-8') === 'NEW' ? 'ok:replaced' : 'ok:no-replace'
    } catch (err) {
      checks.renameOntoExisting = `error:${errno(err)}`
    }
    // 写入「父目录被整体替换」后的私有 session 路径 → ENOENT（I4 前提；§6.1 倒数第二行）
    const parent = path.join(dir, 'lockdir')
    const sess = path.join(parent, 's')
    fs.mkdirSync(parent)
    fs.mkdirSync(sess)
    const staged = path.join(sess, 'holder.staged')
    fs.writeFileSync(staged, 'x')
    fs.rmSync(parent, { recursive: true, force: true })
    fs.mkdirSync(parent)
    try {
      fs.writeFileSync(staged, 'y')
      checks.writeIntoReplacedSession = 'FAIL:no-error'
    } catch (err) {
      checks.writeIntoReplacedSession = errno(err) === 'ENOENT' ? 'ok' : `FAIL:${errno(err)}`
    }
    const required = ['mkdirEexist', 'rmdirNonEmpty', 'rmdirEmpty', 'unlinkDirRefused', 'linkCreate', 'linkSameInode', 'linkOntoExisting']
    const ok = required.every((k) => checks[k] === 'ok')
    return { runtime, checks, ok }
  } catch (err) {
    checks.fatal = `FAIL:${errno(err)}`
    return { runtime, checks, ok: false }
  } finally {
    clean()
  }
}
