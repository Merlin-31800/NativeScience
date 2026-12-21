import { z } from 'zod'
import * as fs from 'fs'
import * as path from 'path'
import { Cron } from 'croner'
import { AgentTool } from './ToolRegistry'
import { clampMaxTurns, clampTimeoutMs, clampMaxRuns, CRON_MAX_RUNS_BOUNDS } from '../../../shared/cronLimits'
import { allowBasisGate } from '../../../shared/nlTaskParse'
import { appendRunRecordLocked, createSkippedRun, loadRuns } from './cronRuns'
import type { CronRun } from '../../../shared/types'
import type { WorkspaceCatalog } from '../../../shared/workspaceCatalog'
import { pathKey, routeSession } from '../../workspaces/routing'

/**
 * R7 Cron 四件套（1:1 cc ScheduleCronTool 家族，核心版）：
 * 5 字段 cron（分 时 日 月 周）持久化于 <workspace>/.nexus/crons.json，
 * 注册表每分钟检查；到点且引擎空闲时触发注入的回调（engine.run(prompt)）。
 * 一次性/有限次语义（AUTO-001，2026-11-06 Batch B）：maxRuns=N 累计定时受理 N 次后自动暂停；
 * 相对一次性（「30分钟后」）经 delayMinutes 由 host 换算为 pinned cron（模型不自算时钟，
 * 规避自算时刻已过导致静默滚一年）。仍披露简化：无时区语义（本地时间）。
 * cron 匹配/下次运行统一用 croner（DST 安全），与渲染层 cronHelper 同源。
 */

export interface CronEntry {
  id: string
  /** Host-confirmed owner. Legacy registries contain only the directory. */
  workspaceId?: string
  title?: string
  prompt: string
  schedule: string
  createdAt: string
  lastFiredAt?: string
  paused?: boolean
  category?: string
  /** 无人值守权限：auto=该任务回合 bypass（默认），ask=需审批（10 分钟超时自动拒绝） */
  permissionMode?: 'auto' | 'ask'
  /** 触发类型抽象占位：当前仅 schedule（cron 定时）一种 */
  trigger?: 'schedule'
  /** 自动暂停原因（连续失败达到阈值时写入，恢复时清除） */
  disabledReason?: string
  failStreak?: number
  /** 任务专属模型（缺省=跟随全局当前模型）；host 侧经 resolveRemoteModel 解析为可信配置 */
  model?: { modelId: string; providerId?: string }
  /** 思考强度（需模型支持 reasoning_effort）；缺省=不发送该参数 */
  reasoningEffort?: 'low' | 'medium' | 'high'
  /** 产出文件存放目录（相对工作区或绝对路径）；触发时注入指令要求 Agent 将产物写入该目录 */
  outputDir?: string
  /** 邮件通知开关（run 终态推送到配置邮箱）；缺省=发送，false=该任务不发 */
  mailNotify?: boolean
  /** 结果邮件附上产出目录中本次执行生成的文件（需 outputDir；上限 5 个/20MB） */
  mailAttachOutputs?: boolean
  /** 显式允许本任务在仓库内写文件并 git 提交/推送（「提交 PR」类任务）；缺省=维持默认禁写策略 */
  allowRepoWrites?: boolean
  /** 能力维度（与审批 permissionMode 正交）：readonly=工具层强制禁写（含 Bash 间接写，fail-closed）；
   * 缺省=allow（允许修改，沿用既有装配）。仅新增档位，存量任务无该字段行为不变 */
  writeAccess?: 'readonly' | 'allow'
  /** 任务级最大执行回合数；缺省=引擎默认 25。钳制 [1,100] */
  maxTurns?: number
  /** 任务级执行墙钟超时（毫秒），到点真实中止回合；缺省=不限时（既有行为）。钳制 [10s, 2h] */
  timeoutMs?: number
  /** 一次性/有限次（AUTO-001）：定时受理次数上限，1=一次性；缺省=无限循环（存量任务行为不变）。钳制 [1,1000] */
  maxRuns?: number
  /** 已定时受理次数（受理即计数；手动 runNow 不计入）。与 maxRuns 配合驱动自动停用 */
  runCount?: number
}

/** 一次性任务在目标分钟之后仍未受理时，返回最近一次已错过的计划时间。 */
export function missedOneShotAt(entry: Pick<CronEntry, 'maxRuns' | 'runCount' | 'lastFiredAt' | 'createdAt' | 'schedule' | 'paused'>, now = new Date()): Date | null {
  if (entry.maxRuns !== 1 || entry.paused || (entry.runCount ?? 0) > 0 || entry.lastFiredAt) return null
  try {
    const createdAt = Date.parse(entry.createdAt)
    const previous = new Cron(entry.schedule).previousRuns(1, now)[0]
    if (!previous || !Number.isFinite(createdAt)) return null
    const currentMinute = new Date(now.getTime())
    currentMinute.setSeconds(0, 0)
    if (previous.getTime() >= currentMinute.getTime() || previous.getTime() < createdAt) return null
    return previous
  } catch {
    return null
  }
}

interface MissedOneShotTxn {
  version: 1
  type: 'missed-one-shot'
  cronId: string
  scheduledAt: string
  reason: string
  run: CronRun
}

export function automationTxnFile(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.nexus', 'automation-txn.json')
}

function writeAutomationTxn(workspaceRoot: string, txn: MissedOneShotTxn): void {
  const file = automationTxnFile(workspaceRoot)
  const tmp = `${file}.${process.pid}.tmp`
  fs.mkdirSync(path.dirname(file), { recursive: true })
  try {
    fs.writeFileSync(tmp, JSON.stringify(txn, null, 2), 'utf-8')
    fs.renameSync(tmp, file)
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }) } catch {}
    throw error
  }
}

function readAutomationTxn(workspaceRoot: string): MissedOneShotTxn | null {
  try {
    const value = JSON.parse(fs.readFileSync(automationTxnFile(workspaceRoot), 'utf-8')) as MissedOneShotTxn
    return value?.version === 1 && value?.type === 'missed-one-shot' && value.run?.runId ? value : null
  } catch {
    return null
  }
}

function clearAutomationTxn(workspaceRoot: string): void {
  try { fs.rmSync(automationTxnFile(workspaceRoot), { force: true }) } catch {}
}

function applyMissedOneShotTxnLocked(workspaceRoot: string, txn: MissedOneShotTxn): CronRun {
  const crons = loadCrons(workspaceRoot)
  const entry = crons.find((item) => item.id === txn.cronId)
  if (entry && !entry.paused) {
    entry.paused = true
    entry.lastFiredAt = txn.scheduledAt
    entry.disabledReason = txn.reason
    saveCrons(workspaceRoot, crons)
  }
  appendRunRecordLocked(workspaceRoot, txn.run)
  clearAutomationTxn(workspaceRoot)
  return txn.run
}

/** 在同一 registry lock + durable intent 下完成「暂停任务 + 写 skipped run」。 */
export function recordMissedOneShotTransaction(workspaceRoot: string, cronId: string, scheduledAt: string, now = new Date()): CronRun | null {
  const token = acquireCronRegistryLock(workspaceRoot)
  if (!token.ok) return null
  try {
    const entry = loadCrons(workspaceRoot).find((item) => item.id === cronId)
    if (!entry || !missedOneShotAt(entry, now)) return null
    const reason = '一次性任务错过执行窗口，已跳过'
    const txn: MissedOneShotTxn = {
      version: 1,
      type: 'missed-one-shot',
      cronId,
      scheduledAt,
      reason,
      run: { ...createSkippedRun(cronId, `cron-${cronId}`, scheduledAt, reason, now.toISOString()), workspaceId: entry.workspaceId }
    }
    writeAutomationTxn(workspaceRoot, txn)
    return applyMissedOneShotTxnLocked(workspaceRoot, txn)
  } finally {
    releaseCronRegistryLock(token.token)
  }
}

/** Host 启动时恢复上次跨文件事务，保证崩溃不会留下半完成的一次性任务。 */
export function reconcileAutomationTransactions(workspaceRoot: string): CronRun[] {
  const token = acquireCronRegistryLock(workspaceRoot)
  if (!token.ok) return []
  try {
    // Read after acquiring the same lock used by writers; this prevents a stale
    // recovery pass from clearing a newer transaction committed by another Host.
    const txn = readAutomationTxn(workspaceRoot)
    return txn ? [applyMissedOneShotTxnLocked(workspaceRoot, txn)] : []
  } finally {
    releaseCronRegistryLock(token.token)
  }
}

export { CRON_DEFAULT_MAX_TURNS, CRON_MAX_TURNS_BOUNDS, CRON_TIMEOUT_MS_BOUNDS, clampMaxTurns, clampTimeoutMs } from '../../../shared/cronLimits'

let cronRunnerCallback: ((prompt: string, schedule: string, entry: CronEntry, token: LockToken) => Promise<void>) | null = null
let cronRunRecordedCallback: ((run: CronRun) => void) | null = null
let cronSessionWorkspace: ((sessionId: string, directory: string) => Promise<CronScope>) | undefined
let cronWorkspaceRoot: string | null = null
let checkerTimer: ReturnType<typeof setInterval> | null = null

export function registerCronRunner(
  workspaceRoot: string,
  callback: (prompt: string, schedule: string, entry: CronEntry, token: LockToken) => Promise<void>,
  onRunRecorded?: (run: CronRun) => void,
  sessionWorkspace?: (sessionId: string, directory: string) => Promise<CronScope>
): void {
  cronRunnerCallback = callback
  cronRunRecordedCallback = onRunRecorded ?? null
  cronSessionWorkspace = sessionWorkspace
  // 桌面切换工作区后重挂：定时器全局唯一，但检查目标与回调都跟随最新注册
  cronWorkspaceRoot = workspaceRoot
  if (checkerTimer) return
  checkerTimer = setInterval(() => {
    if (cronWorkspaceRoot) void checkAndFire(cronWorkspaceRoot)
  }, 60_000)
  // 不阻止进程退出
  ;(checkerTimer as any).unref?.()
}

export function stopCronRunner(): void {
  if (checkerTimer) {
    clearInterval(checkerTimer)
    checkerTimer = null
  }
  cronRunnerCallback = null
  cronRunRecordedCallback = null
  cronSessionWorkspace = undefined
  cronWorkspaceRoot = null
}

export function cronsFile(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.nexus', 'crons.json')
}

// ============ 定时任务文件写入策略（2026-11-01 用户指令，仅作用于 cron 会话） ============
// 未指定产出目录且提示词无写文件意图时：即便自动执行权限(bypass)也禁止写文件——
// 通过 per-session deny 规则实现（PermissionEngine 决策序 deny 最前，压过 bypass）。
/** 产出文件默认目录（P3① 收敛：相对工作区解析，替代硬编码开发机路径）；未配置 outputDir 但任务确需写文件时使用 */
export const DEFAULT_CRON_OUTPUT_DIR = 'outputs'

/** deny 规则覆盖的文件写工具（Bash 不拦——巡检命令合法，靠指令层约束重定向写） */
export const CRON_WRITE_TOOLS = ['Write', 'Edit', 'EditFile', 'write_to_file', 'edit_file', 'replace_file_content', 'NotebookEdit'] as const

/** 提示词是否明确要求产出/保存文件（决定是否放行写权限） */
export function cronPromptWantsFiles(prompt: string): boolean {
  return /写入|写到|保存|导出|输出到|存到|落盘|生成.{0,16}(文件|报告|文档|清单|周报|日报|简报)|save|write|export|dump/i.test(prompt)
}

/**
 * 构建执行指令与写权限决策：
 * - allowRepoWrites → 不注入禁写指令也不加 deny（产出目录仅作保存位置提示）
 * - outputDir 或提示词写意图 → 注入产出目录指令（outputDir 优先，否则默认目录）
 * - 否则 → 注入"不要写任何文件"指令 + restrictFileWrites=true（deny 规则硬约束）
 */
export function buildCronExecutionDirective(entry: { prompt: string; outputDir?: string; allowRepoWrites?: boolean }): { prompt: string; restrictFileWrites: boolean } {
  const configured = entry.outputDir?.trim()
  // 所有 cron 回合统一要求：最终回复只输出任务成果本身，不带过程叙述（邮件/历史摘要直接取用）
  const finalReplyRule = '\n\n[系统指令] 任务完成时，最终回复只输出任务成果本身（如简报正文、结论清单、核对结果），不要叙述执行过程、检索尝试、方法说明或异常处理细节。输出必须使用 Markdown 格式以便邮件富文本呈现：小节用「## 小节名」，要点用「- 」列表，关键结论与名称用 **加粗**，信息来源用「[名称](https://网址)」链接形式（逐条给出）。'
  if (entry.allowRepoWrites) {
    const suffix = configured
      ? `\n\n[系统指令] 请将本次任务产出的文件保存到目录：${configured}（相对路径则相对当前工作区解析）；对当前仓库的代码修改与 git 提交/推送不受此限制。`
      : '\n\n[系统指令] 本任务允许在当前工作区仓库内创建、修改文件，并执行 git 提交、推送等仓库写操作。'
    return { prompt: `${entry.prompt}${suffix}${finalReplyRule}`, restrictFileWrites: false }
  }
  const targetDir = configured || (cronPromptWantsFiles(entry.prompt) ? DEFAULT_CRON_OUTPUT_DIR : undefined)
  if (targetDir) {
    return {
      prompt: `${entry.prompt}\n\n[系统指令] 请将本次任务产出的所有文件保存到目录：${targetDir}（相对路径则相对当前工作区解析）；不要写入其他目录，也不要通过命令行重定向写文件。${finalReplyRule}`,
      restrictFileWrites: false
    }
  }
  return {
    prompt: `${entry.prompt}\n\n[系统指令] 本次任务不要创建、修改或删除任何文件，也不要通过命令行写文件；所有结果直接在回复中给出，且只输出任务成果本身，不要叙述执行过程。${finalReplyRule}`,
    restrictFileWrites: true
  }
}

export function loadCrons(workspaceRoot: string): CronEntry[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(cronsFile(workspaceRoot), 'utf-8'))
    return Array.isArray(parsed?.crons) ? parsed.crons : []
  } catch {
    return []
  }
}

// Only the desktop task editor may show an unassigned legacy entry for
// explicit recovery. An ambiguous task must never run in the selected sibling.
type CronScope = ReturnType<typeof cronScope>
export function cronScope(catalog: WorkspaceCatalog, directory: string, selectedId?: string) {
  const workspaceId = routeSession(catalog, '', directory, selectedId)
  const key = pathKey(directory)
  const shared = catalog.workspaces.filter(w => pathKey(w.path) === key).length > 1
  function membership(id: string, assigned?: string) {
    const sessionOwner = catalog.sessionWorkspaces[`cron-${id}`]
    if (assigned && sessionOwner && assigned !== sessionOwner) return 'other'
    const owner = assigned ?? sessionOwner
    if (!owner) return shared ? 'unassigned' : 'own'
    return owner === workspaceId ? 'own' : 'other'
  }
  return { workspaceId, membership }
}

/** The caller supplies the host's selection separately from the untrusted task draft. */
export function saveCronTask(workspaceRoot: string, draft: CronEntry, workspaceId: string, mode?: 'pause'): CronEntry {
  const saved = updateCrons(workspaceRoot, crons => {
    const index = crons.findIndex(c => c.id === draft.id)
    const current = crons[index]
    if (current?.workspaceId && current.workspaceId !== workspaceId) throw new Error('Task belongs to another workspace')
    if (mode === 'pause') {
      if (!current || typeof draft.paused !== 'boolean') throw new Error('Invalid task pause request')
      current.paused = draft.paused
      delete current.disabledReason
      return current
    }
    const task = { ...current, ...draft, workspaceId }
    if (index < 0) crons.push(task)
    else crons[index] = task
    return task
  })
  if (!saved) throw new Error('Cron registry is busy; retry the save')
  return saved
}

export function saveCrons(workspaceRoot: string, crons: CronEntry[]): void {
  const dir = path.join(workspaceRoot, '.nexus')
  fs.mkdirSync(dir, { recursive: true })
  // 原子替换（B1）：写临时文件后 rename，杜绝写中途崩溃留下半截 JSON（读侧会把坏文件当空注册表）
  const file = cronsFile(workspaceRoot)
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify({ crons }, null, 2), 'utf-8')
  fs.renameSync(tmp, file)
}

// ============ 注册表跨进程写锁（Phase 1A：接入 Phase 0 v2.1 锁原语，原 B1 mkdir+rm 协议退役） ============
// 锁协议 = AUTOMATION_LOCK_PROTOCOL_REDESIGN.md v2.1（受约束破坏目录锁 + 调用者作用域释放令牌）。
// 与触发锁（cron-<id>.fire.lock，仍为 B1 协议，Phase 1B 接入）互不干扰：不同 lockPath、不同协议实例。
// 锁内完成「读取→校验→修改→写入」整个序列，锁外不得持有旧快照覆盖写。
import { createLockEngine, fsSupportProbe, type LockToken } from '../../automation/lock-primitive/pidLockDir'

// F-1（Phase 1A 审查）：生产 log sink——§4.6 协议事件分级映射到 console（cronTools 既有日志面），
// 不吞异常（console 实现不抛；若宿主环境重写 console 抛错属环境故障，如实上抛）
const registryLockEngine = createLockEngine({
  log: (level, event, fields) => {
    const line = `[cron-lock] ${event} ${JSON.stringify(fields)}`
    if (level === 'ERROR' || level === 'CRITICAL') console.error(line)
    else if (level === 'WARN') console.warn(line)
    else console.log(line)
  },
})

const fsProbeCache = new Map<string, boolean>()
function hasSupportedLockFs(workspaceRoot: string): boolean {
  const cached = fsProbeCache.get(workspaceRoot)
  if (cached !== undefined) return cached
  try {
    const result = fsSupportProbe(workspaceRoot)
    fsProbeCache.set(workspaceRoot, result.ok)
    if (!result.ok) console.error(`[cron-lock] filesystem probe failed for ${workspaceRoot}: ${JSON.stringify(result.checks)}`)
    return result.ok
  } catch (error) {
    fsProbeCache.set(workspaceRoot, false)
    console.error('[cron-lock] filesystem probe threw; locking disabled', error)
    return false
  }
}

/** runNow 手动触发记账（F-2 修复）：锁忙时有限重试，显式区分 recorded（记账成功）/ busy-exhausted（重试耗尽）。
 *  write 幂等（对同一任务重复写同一 lastFiredAt 值无害）；阻塞式等待仅用于手动触发路径（总时长 ≤ attempts×delayMs）。 */
export function recordManualFireAccounting(
  workspaceRoot: string,
  write: (crons: CronEntry[]) => boolean,
  attempts = 3,
  delayMs = 150
): 'recorded' | 'busy-exhausted' {
  for (let i = 0; i < attempts; i++) {
    const r = updateCrons(workspaceRoot, write)
    if (r !== undefined) return 'recorded'
    if (i < attempts - 1) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs)
  }
  return 'busy-exhausted'
}

function cronRegistryLockFile(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.nexus', 'crons.json.lock')
}

/**
 * 注册表原子 RMW 段（B1）：持跨进程写锁完成「读取→修改→保存」。
 * fn 在锁内修改数组；返回 false 表示无修改（跳过保存），其余返回值透传给调用方。
 * fn 抛错时锁经 finally 释放、文件保持原内容。全部 crons.json 写者必须经此函数。
 */
export function updateCrons<T>(workspaceRoot: string, fn: (crons: CronEntry[]) => T): T | undefined {
  const t = acquireCronRegistryLock(workspaceRoot)
  if (!t.ok) {
    // 另一进程正持有：让出本次更新（调用方语义=稍后重试或放弃；调度记账场景下一 tick 自然补上）
    return undefined
  }
  try {
    const crons = loadCrons(workspaceRoot)
    const result = fn(crons)
    if (result !== false) saveCrons(workspaceRoot, crons)
    return result
  } finally {
    releaseCronRegistryLock(t.token) // 所有权出口唯一收口：fn 抛错/提前 return 均经 finally 释放
  }
}

// ============ 跨进程触发互斥（2026-11-01：同工作区多实例双调度修复） ============
// 同一工作区被多个 app 实例打开时，各实例 checker 会在同一分钟对同一任务各触发一次，
// 且旧实例 run 结束时的全量 saveCrons 会复活期间被删除的任务。
// 触发前抢 O_EXCL 锁（持有者 pid 存活则跳过，已死则接管）；保存前重读磁盘按 id 合并。

function cronLockFile(workspaceRoot: string, cronId: string): string {
  const safe = cronId.replace(/[^a-zA-Z0-9_-]/g, '_')
  return path.join(workspaceRoot, '.nexus', `cron-${safe}.fire.lock`)
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

/** 抢占某任务的触发锁（Phase 1B Batch 1：v2.1 原语 token 化，与注册表锁共用同一 engine 实例=M-1）；
 *  持有者进程存活（含本进程重叠 tick）时返回 {ok:false}，持有者已死或锁陈旧损坏则按协议恢复接管 */
export function acquireCronFireLock(workspaceRoot: string, cronId: string): { ok: true; token: LockToken } | { ok: false } {
  if (!hasSupportedLockFs(workspaceRoot)) return { ok: false }
  return registryLockEngine.acquire(cronLockFile(workspaceRoot, cronId))
}

/** 释放触发锁（Phase 1B：唯一入参=acquire 返回的令牌；重复/迟到释放经 RL1 状态机无害化） */
export function releaseCronFireLock(token: LockToken): void {
  registryLockEngine.release(token)
}

/** 抢占注册表写锁（Phase 1A token 化）：成功返回 {ok, token}，释放责任归调用方（唯一释放通道=token）；
 *  持有者进程存活（含本进程）时返回 {ok:false}，持有者已死或锁陈旧损坏则按协议恢复接管 */
export function acquireCronRegistryLock(workspaceRoot: string): { ok: true; token: LockToken } | { ok: false } {
  if (!hasSupportedLockFs(workspaceRoot)) return { ok: false }
  return registryLockEngine.acquire(cronRegistryLockFile(workspaceRoot))
}

/** 释放注册表写锁（Phase 1A：唯一入参=acquire 返回的令牌；重复/迟到释放经 RL1 状态机无害化） */
export function releaseCronRegistryLock(token: LockToken): void {
  registryLockEngine.release(token)
}


/** holderless 锁目录的恢复阈值：目录创建超此时长仍无 holder = 创建者已死（写入窗口仅微秒级） */
export const HOLDER_RECOVER_MS = 5_000

/**
 * mkdir 原子目录锁（B1 修复批）：目录创建排他在 node/bun × Windows/POSIX 可靠。
 * bun/Windows 的已知异常为 O_EXCL 创建偶发伪 EPERM（独立实验 16-21 次/300 轮；wx 协议未复现双持锁，
 * 迁移 mkdir 的动机是规避该 fail-closed 漏触发与 wx 的 EEXIST 高重试）。
 * 接管协议：rm→mkdir→写 holder→**归属校验**（重读 holder 非 pid=自己即让位）——双接管者交错时
 * 最后写 holder 者胜出，输者在校验处放弃（从未进入临界区），单持性成立。
 * holderless：目录创建超 HOLDER_RECOVER_MS 仍无 holder → 视为创建者已死，走同一路径恢复；
 * 5s 内视为正在创建（fail-safe 持有中）。活持有者 holder 完整可读 → 走 pid 判活，绝不误接管。
 */
function acquirePidLockDir(lockPath: string, attempt = 0): boolean {
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true })
    fs.mkdirSync(lockPath)
    fs.writeFileSync(path.join(lockPath, 'holder'), JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }))
    return true
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST' || attempt >= 2) return false
    let holderPid: number | undefined
    let holderErr: 'missing' | 'unreadable' | undefined
    try {
      holderPid = JSON.parse(fs.readFileSync(path.join(lockPath, 'holder'), 'utf-8'))?.pid
    } catch (e) {
      holderErr = (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing' : 'unreadable'
    }
    if (holderPid !== undefined) {
      if (holderPid === process.pid || isPidAlive(holderPid)) return false
      return takeoverPidLockDir(lockPath, attempt) // holder 可读且 pid 已死 → 接管
    }
    // holder 缺失/不可读：lockPath 为文件 = 旧协议残留 → 迁移；目录 mtime < 5s = 正在创建 → 持有中；超时 → 恢复
    try {
      const st = fs.statSync(lockPath)
      if (!st.isFile() && Date.now() - st.mtimeMs < HOLDER_RECOVER_MS) return false
    } catch {
      return false
    }
    console.error(`[cron] 锁目录无有效 holder（${holderErr ?? 'stale-file'}），执行恢复接管：${lockPath}`)
    return takeoverPidLockDir(lockPath, attempt)
  }
}

/** 接管：删除旧锁 → 重建 → 写 holder → 归属校验（非本进程 = 另一接管者胜出，让位不删除对方） */
function takeoverPidLockDir(lockPath: string, attempt: number): boolean {
  try {
    fs.rmSync(lockPath, { recursive: true, force: true })
  } catch {
    return false
  }
  try {
    fs.mkdirSync(lockPath)
    fs.writeFileSync(path.join(lockPath, 'holder'), JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }))
  } catch {
    return false
  }
  try {
    const mine = JSON.parse(fs.readFileSync(path.join(lockPath, 'holder'), 'utf-8'))
    return mine?.pid === process.pid
  } catch {
    return false
  }
}

function releasePidLockDir(lockPath: string): void {
  try {
    const holder = JSON.parse(fs.readFileSync(path.join(lockPath, 'holder'), 'utf-8'))
    if (holder?.pid === process.pid) fs.rmSync(lockPath, { recursive: true, force: true })
  } catch {}
}

/** delayMinutes 合法域（对齐 ZCode CronCreate 上限=一年）；relative 一次性专用 */
export const CRON_DELAY_MINUTES_BOUNDS: Readonly<[number, number]> = [1, 525_600]

/**
 * 相对一次性（AUTO-001）：host 以自身时钟把 delayMinutes 换算为 pinned cron（分 时 日 月 *）。
 * 目标分钟向上取整（绝不早于 now+delay）；模型不经手时钟换算——规避模型自算时刻已过、
 * pinned 日期不匹配导致任务静默滚一年（ZCode CronCreate 同款警告的根因）。
 */
export function pinnedCronForDelay(delayMinutes: number, from: Date = new Date()): string {
  const target = new Date(Math.ceil((from.getTime() + delayMinutes * 60_000) / 60_000) * 60_000)
  return `${target.getMinutes()} ${target.getHours()} ${target.getDate()} ${target.getMonth() + 1} *`
}

export function validateCronSchedule(schedule: string): string | null {  const fields = schedule.trim().split(/\s+/)
  if (fields.length !== 5) return 'Cron schedule must have exactly 5 fields: minute hour day-of-month month day-of-week'
  const ranges: Array<[number, number]> = [
    [0, 59],
    [0, 23],
    [1, 31],
    [1, 12],
    [0, 6],
  ]
  for (let i = 0; i < 5; i++) {
    const field = fields[i]
    if (field === '*') continue
    for (const part of field.split(',')) {
      const stepParts = part.split('/')
      const base = stepParts[0]
      const rangeForm = /^(\*|\d+)(-\d+)?$/.exec(base)
      if (!rangeForm) return `Invalid cron field "${field}" (position ${i + 1})`
      if (base !== '*') {
        const num = parseInt(base, 10)
        const [min, max] = ranges[i]
        const hi = base.includes('-') ? parseInt(base.split('-')[1], 10) : num
        if (num < min || hi > max) return `Cron field "${field}" out of range (${min}-${max}) at position ${i + 1}`
      }
      if (stepParts[1] !== undefined && !/^\d+$/.test(stepParts[1])) {
        return `Invalid step in cron field "${field}"`
      }
    }
  }
  // 语义校验交给 croner（与渲染层下次运行计算同源），覆盖手写检查遗漏的形态
  try {
    new Cron(schedule.trim())
    return null
  } catch (error) {
    return error instanceof Error ? error.message : 'Invalid cron schedule'
  }
}

/**
 * 5 字段 cron → 人话节奏描述（P3③④：title 缺省与 CronUpdate 节奏同步共用）。
 * 语义与渲染层 cronHelper.parseCronToConfig 对齐；解析不了的形态原样回显 schedule。
 */
export function cadenceLabel(schedule: string): string {
  const f = schedule.trim().split(/\s+/)
  if (f.length !== 5) return schedule
  const [m, h, dom, mon, dow] = f
  const time = `${h.padStart(2, '0')}:${m.padStart(2, '0')}`
  // 非「纯数字固定值」的形态（区间/步长/列表/通配）不做节奏推断，原样回显——防错误声明
  const isPlain = (v: string) => /^\d+$/.test(v)
  if (dom !== '*' && mon !== '*') return `每年 ${mon.padStart(2, '0')}月${dom.padStart(2, '0')}日 ${time}` // P3：循环语义由 maxRuns 表达，标题不声明「一次性」
  if (mon !== '*' && dom === '*' && isPlain(mon)) return `每年 ${mon.padStart(2, '0')}月 ${time}`
  if (dom !== '*' && isPlain(dom) && mon === '*' && isPlain(h) && isPlain(m)) return `每月 ${Number(dom)} 日 ${time}`
  if (dow !== '*' && isPlain(h) && isPlain(m)) {
    const names = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
    const days = dow.split(',').flatMap((p) => {
      const r = /^(\d+)-(\d+)$/.exec(p)
      if (r) {
        const a = Number(r[1])
        const b = Number(r[2])
        return a <= b && b <= 6 ? Array.from({ length: b - a + 1 }, (_, i) => a + i) : []
      }
      const n = Number(p)
      return Number.isInteger(n) && n >= 0 && n <= 6 ? [n] : []
    })
    const label = [...new Set(days)].sort((a, b) => a - b).map((d) => names[d % 7]).join('、')
    return `${label || '每周'} ${time}`
  }
  if (h === '*' && dom === '*' && mon === '*' && dow === '*') {
    if (m === '*') return '每分钟'
    if (m.startsWith('*/')) return `每 ${Number(m.slice(2))} 分钟`
    if (isPlain(m)) return `每小时第 ${Number(m)} 分`
    return schedule
  }
  if (dom === '*' && mon === '*' && dow === '*' && isPlain(h) && isPlain(m)) return `每天 ${time}`
  return schedule // 区间/步长小时、固定小时+分钟步长等复杂形态：原样回显（防错误节奏声明，P3 问题 2）
}

export function cronMatchesNow(schedule: string, now: Date): boolean {
  if (schedule.trim().split(/\s+/).length !== 5) return false
  try {
    // croner 按 pattern 粒度精确匹配：5 字段 pattern 要求秒=0，先归零再匹配
    const minute = new Date(now.getTime())
    minute.setSeconds(0, 0)
    return new Cron(schedule.trim()).match(minute)
  } catch {
    return false
  }
}

/** 受理与记账的正常间隔上限：正常触发中 startRun 与 lastFiredAt 记账相差毫秒级，
 *  超过此间隔的 running 记录 = 「受理后未及记账就退出」的崩溃窗口孤儿（B1 崩溃窗口去重判据） */
export const CRON_ORPHAN_ACCOUNT_GAP_MS = 60_000

/**
 * 触发记账 + 一次性/有限次自动停用（AUTO-001）：受理即计数（manual runNow 不走此路径），
 * 达 maxRuns 上限自动暂停——条目保留（历史/审计可查，runs.jsonl 按 cronId 关联），恢复=手动继续。
 * 在 checkAndFire 的注册表锁内 RMW 调用；孤儿补记账路径同用本函数保持计数口径一致。
 */
export function accountScheduledFire(entry: CronEntry, firedAt: string): void {
  entry.lastFiredAt = firedAt
  entry.runCount = (entry.runCount ?? 0) + 1
  if (entry.maxRuns != null && entry.runCount >= entry.maxRuns) {
    entry.paused = true
    entry.disabledReason = entry.maxRuns <= 1 ? '一次性任务已执行，自动停用' : `已完成 ${entry.maxRuns} 次执行，自动停用`
  }
}

/**
 * 忙跳过回冲（P2-3）：受理即计数是崩溃安全的最小口径，但 busy-skip=零执行——
 * 终态收割时回冲该次配额；若停用来自本次完成记账（reason 含「自动停用」；
 * 失败自动暂停=「自动暂停」、用户手动暂停无 reason，均不解除）则解除停用重新武装，
 * 后续窗口真实执行。锁忙放弃该次回冲（WARN 可观测，与既有记账失败窗口同性质）。
 */
export function revertSkippedFire(workspaceRoot: string, cronId: string): void {
  const done = updateCrons(workspaceRoot, (crons) => {
    const e = crons.find((c) => c.id === cronId)
    if (!e || e.maxRuns == null) return false
    e.runCount = Math.max(0, (e.runCount ?? 0) - 1)
    if (e.paused && e.runCount < e.maxRuns && typeof e.disabledReason === 'string' && e.disabledReason.includes('停用')) {
      e.paused = false
      delete e.disabledReason
    }
    return true
  })
  if (done === undefined) console.warn('[cron] 忙跳过回冲失败（注册表锁忙），该次配额回冲未落盘：' + cronId)
}

export async function checkAndFire(workspaceRoot: string, options?: { onlyMissedOneShot?: boolean }): Promise<string[]> {
  const fired: string[] = []
  if (!cronRunnerCallback) return fired
  const crons = loadCrons(workspaceRoot)
  const now = new Date()
  for (const cron of crons) {
    // Re-registering while the previous callback was awaiting admission
    // must never send this directory's remaining tasks to a different root.
    if (cronWorkspaceRoot !== workspaceRoot || !cronRunnerCallback) break
    if (cron.paused) continue
    if (validateCronSchedule(cron.schedule)) continue
    if (options?.onlyMissedOneShot && cron.maxRuns !== 1) continue
    if (cron.lastFiredAt && now.getTime() - new Date(cron.lastFiredAt).getTime() < 55_000) continue
    const matchesNow = cronMatchesNow(cron.schedule, now)
    const mayBeMissedOneShot = cron.maxRuns === 1 && !cron.lastFiredAt && !cron.paused
    if (options?.onlyMissedOneShot && !mayBeMissedOneShot) continue
    if (!matchesNow && !mayBeMissedOneShot) continue
    // 另一实例（或本进程重叠 tick）正持有该任务的触发锁 → 跳过，防同分钟双触发
    const t = acquireCronFireLock(workspaceRoot, cron.id)
    if (!t.ok) continue
    // 所有权标志 + try/finally（v2.1 §9.2）：'local'=释放责任在本函数；'handed-off'=token 已移交宿主闭包
    let ownership: 'local' | 'handed-off' = 'local'
    try {
      // M-5 测试屏障（env 门控，生产零行为差异）：fresh-read 前「已持锁」确定性屏障（T-fresh-dedup-exit）
      const barrierDir = process.env.NEXUS_CRON_BARRIER_DIR
      if (barrierDir) {
        fs.writeFileSync(path.join(barrierDir, `acquired-${cron.id}`), '1')
        const dl = Date.now() + 30000
        while (!fs.existsSync(path.join(barrierDir, `go-${cron.id}`)) && Date.now() < dl) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
        }
      }
      // 锁内重读记账状态（B1）：本 tick 开头的 loadCrons 副本可能过期——重叠 tick 可能已触发
      // 同一任务并即时记账；以盘上最新值为准做 55s 去重与孤儿判据，堵住 stale 副本双跑窗口
      const freshEntry = loadCrons(workspaceRoot).find((c) => c.id === cron.id)
      if (!freshEntry || freshEntry.paused || freshEntry.schedule !== cron.schedule) continue
      if (freshEntry.lastFiredAt && now.getTime() - new Date(freshEntry.lastFiredAt).getTime() < 55_000) continue // fresh-dedup：finally 释放（修复 B1 :359 泄漏）
      const missedAt = missedOneShotAt(freshEntry, now)
      if (missedAt) {
        const missedRun = recordMissedOneShotTransaction(workspaceRoot, cron.id, missedAt.toISOString(), now)
        if (missedRun) cronRunRecordedCallback?.(missedRun)
        continue
      }
      if (!matchesNow) continue
      // 崩溃窗口去重（B1）：最新记录仍 running 且受理时刻远晚于记账 → 上次受理因退出未及记账，
      // 本调度窗口已被其覆盖 → 补记账（lastFiredAt=孤儿 startedAt）并跳过，防同一窗口重复受理
      const latest = loadRuns(workspaceRoot, cron.id, 1)[0]
      const lastAccounted = freshEntry.lastFiredAt ? new Date(freshEntry.lastFiredAt).getTime() : 0
      if (latest && latest.status === 'running' && new Date(latest.startedAt).getTime() - lastAccounted > CRON_ORPHAN_ACCOUNT_GAP_MS) {
        const orphanAccounted = updateCrons(workspaceRoot, (fresh) => {
          const mine = fresh.find((c) => c.id === cron.id)
          // 孤儿=已受理未记账的崩溃窗口残留：补记账同时计数（口径一致），一次性任务据此正确停用
          if (mine) accountScheduledFire(mine, latest.startedAt)
          return Boolean(mine)
        })
        if (orphanAccounted === undefined) console.error('[cron] 孤儿 lastFiredAt 补记账失败（注册表锁忙），孤儿条件持续成立时下一窗口将重试：', cron.id)
        continue // 孤儿分支：无 run 接手锁 → finally 释放（原就地释放收口到 finally）
      }
      fired.push(cron.id)
      let accepted = false
      try {
        // 回调契约（B1 → Phase 1B）：只等受理（startRun+submit），不等 Agent 完整执行——
        // run 终态由宿主异步收割，挂死 run 不再阻塞后续任务的受理；
        // 第 4 参 token=触发锁所有权移交宿主闭包（entry.ts cronRegister），done.then/catch 负责终态释放
        await cronRunnerCallback(freshEntry.prompt, freshEntry.schedule, freshEntry, t.token)
        accepted = true
      } catch (err) {
        console.error('[cron] runner failed for', cron.id, err)
      }
      if (accepted) {
        // 所有权移交完成：本函数不再消费令牌；run 终态收割由宿主释放（entry.ts cronRegister），
        // 跨实例「run 未终态不重复受理」由锁存续保证；挂死 run 的锁持至进程重启（B2 墙钟落地后自愈）
        ownership = 'handed-off'
        const accounted = updateCrons(workspaceRoot, (fresh) => {
          const mine = fresh.find((c) => c.id === cron.id)
          if (mine) accountScheduledFire(mine, now.toISOString())
          return Boolean(mine)
        })
        if (accounted === undefined) console.error('[cron] lastFiredAt 记账失败（注册表锁忙），下一窗口将补记账：', cron.id)
      }
      // 受理失败：ownership 仍 'local' → finally 释放（下一窗口可重试）
    } finally {
      if (ownership === 'local') releaseCronFireLock(t.token) // 未移交出口唯一收口（RL1 幂等）
    }
  }
  return fired
}

// ============ CronCreate ============
export const cronCreateTool: AgentTool = {
  name: 'CronCreate',
  aliases: ['cron_create', 'schedule_cron'],
  description:
    'Create a scheduled task: when the schedule matches, the given prompt is submitted to the agent as a new user turn. Persists to .nexus/crons.json and syncs with the desktop Scheduled Tasks view. Create directly from the user request — do not run exploratory commands first. TIME SEMANTICS: recurring request ("每天9点", "weekdays at 9") → pass a 5-field cron schedule (minute hour day-of-month month day-of-week), omit maxRuns. ONE-TIME request → pass maxRuns:1, with EITHER an absolute pinned schedule (pin minute, hour, day-of-month AND month to the target wall-clock time, e.g. tomorrow 9am = "0 9 <D> <M> *") OR — for relative phrasing ("30分钟后", "in 2 hours") — delayMinutes (1-525600) INSTEAD of schedule: the host converts it using its own clock; NEVER compute a clock time yourself, a self-computed minute that already passed silently rolls a pinned schedule a full year forward. FINITE runs ("连续3天", "共5次") → recurring schedule + maxRuns:N (1-1000); the task auto-pauses after N scheduled fires (manual runs do not count) and its history stays inspectable. Tasks default to READ-ONLY execution (writeAccess: readonly — no file modifications, no MCP writes); pass writeAccess:"allow" with allowBasis ONLY when the user explicitly asked to modify files/repo (verbatim phrase required — the user approves the parameters). After creating, summarize: task name, schedule or one-shot target time, run-count semantics (once / N times / recurring), next run, output location, anything the user still needs to do (e.g. mailbox auth code), and state honestly what was NOT verified.',
  searchHint: 'schedule recurring cron timed task every reminder once delay minutes',
  isReadOnly: () => false,
  // P3②：requiresApproval 已移除——引擎路径从不消费该属性（query.ts 仅无 PermissionEngine
  // 回落分支读取）；审批语义由 PermissionEngine 承接（ask 档真审批卡、无人值守 A7 deny、
  // 交互 bypass=有意放行并已登记）。
  maxResultSizeChars: 3_000,
  parameters: z.object({
    title: z.string().optional().describe('Human-readable title or summary of the task (e.g. "每日技术简报", "每周财务对账")'),
    prompt: z.string().min(1).describe('The prompt to submit to the agent when the schedule fires'),
    schedule: z
      .string()
      .optional()
      .describe('5-field cron schedule in local time: minute hour day-of-month month day-of-week (e.g. "0 9 * * 1-5" = weekdays at 09:00). For one-time tasks pin day-of-month AND month and pass maxRuns:1. Omit when using delayMinutes.'),
    delayMinutes: z
      .number()
      .int()
      .optional()
      .describe('Minutes from now for a RELATIVE one-time task ("30分钟后"). Host converts to an exact schedule with its own clock. Mutually exclusive with schedule; implies maxRuns=1.'),
    maxRuns: z.number().int().optional().describe('Total scheduled runs before the task auto-pauses: 1 = one-time task, N = finite runs ("共N次"). Omit for indefinite recurrence.'),
    category: z.string().optional().describe('Optional category tag, e.g. "daily", "dev", "finance"'),
    outputDir: z.string().optional().describe('Directory where this task saves its outputs (relative to workspace or absolute). Provide ONLY when the user explicitly specified a location; copy it verbatim.'),
    mailNotify: z.boolean().optional().describe('Email the run result to the configured mailbox after each run. Provide only when the user asked for email delivery.'),
    mailAttachOutputs: z.boolean().optional().describe('Attach generated output files to that email (requires outputDir).'),
    maxTurns: z.number().int().optional().describe('Max reasoning turns per run (1-100, default 25).'),
    timeoutMs: z.number().int().optional().describe('Wall-clock timeout per run in ms (10000-7200000, default unlimited).'),
    writeAccess: z.enum(['readonly', 'allow']).optional().describe('Task write capability. ONLY pass "allow" when the user explicitly asked to modify files/repo, and include allowBasis. Default readonly.'),
    allowBasis: z.string().optional().describe('Verbatim phrase from the user request that justifies writeAccess "allow" (required when allow).'),
  }),
  execute: async ({ title, prompt, schedule, delayMinutes, maxRuns, category, outputDir, mailNotify, mailAttachOutputs, maxTurns, timeoutMs, writeAccess, allowBasis }: { title?: string; prompt: string; schedule?: string; delayMinutes?: number; maxRuns?: number; category?: string; outputDir?: string; mailNotify?: boolean; mailAttachOutputs?: boolean; maxTurns?: number; timeoutMs?: number; writeAccess?: 'readonly' | 'allow'; allowBasis?: string }, context) => {
    // AUTO-001 时间语义闸：schedule 与 delayMinutes 二选一；显式非法值报错而非静默回落（回落=无限循环是最坏语义）
    if (delayMinutes !== undefined && schedule) throw new Error('Pass either schedule (5-field cron) or delayMinutes (relative one-time), not both')
    if (delayMinutes === undefined && !schedule) throw new Error('Provide schedule (5-field cron, e.g. "0 9 * * *") or delayMinutes (minutes from now)')
    const clampedMaxRuns = clampMaxRuns(maxRuns)
    if (maxRuns !== undefined && clampedMaxRuns === undefined) throw new Error(`maxRuns must be an integer in [${CRON_MAX_RUNS_BOUNDS[0]}, ${CRON_MAX_RUNS_BOUNDS[1]}]`)
    let effectiveSchedule = (schedule ?? '').trim()
    let effectiveMaxRuns = clampedMaxRuns
    if (delayMinutes != null) {
      const d = Math.round(delayMinutes)
      if (!Number.isFinite(d) || d < CRON_DELAY_MINUTES_BOUNDS[0] || d > CRON_DELAY_MINUTES_BOUNDS[1]) {
        throw new Error(`delayMinutes must be an integer in [${CRON_DELAY_MINUTES_BOUNDS[0]}, ${CRON_DELAY_MINUTES_BOUNDS[1]}] (minutes from now)`)
      }
      if (maxRuns != null && maxRuns !== 1) throw new Error('delayMinutes creates a one-time task (runs once); do not combine with maxRuns > 1')
      effectiveSchedule = pinnedCronForDelay(d)
      effectiveMaxRuns = 1
    }
    const invalid = validateCronSchedule(effectiveSchedule)
    if (invalid) throw new Error(invalid)
    // P0 权限缺省 + Batch 6 机械闸：allow 仅当依据逐字出自 prompt 且命中修改语义
    // 关键词（allowBasisGate）；否则强制只读。审批卡展示全部参数供用户确认
    const effectiveWriteAccess = writeAccess === 'allow' && allowBasisGate(allowBasis, prompt) ? 'allow' : 'readonly'
    const scope = await cronSessionWorkspace?.(context.sessionId ?? '', context.workspaceRoot)
    const entry: CronEntry = {
      id: `cron_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      workspaceId: scope?.workspaceId,
      // P3④：title 缺省保留节奏语义（人话节奏+指令片段），不再裸 slice 丢频率词
      title: title?.trim() || `${cadenceLabel(effectiveSchedule)}：${prompt.slice(0, 24)}`,
      prompt: prompt.trim(),
      schedule: effectiveSchedule,
      category,
      createdAt: new Date().toISOString(),
      paused: false,
      writeAccess: effectiveWriteAccess,
      outputDir: outputDir?.trim() || undefined,
      mailNotify: typeof mailNotify === 'boolean' ? mailNotify : undefined,
      mailAttachOutputs: mailAttachOutputs === true ? true : undefined,
      maxTurns: clampMaxTurns(maxTurns),
      timeoutMs: clampTimeoutMs(timeoutMs),
      maxRuns: effectiveMaxRuns
    }
    // B1：注册表写者统一走跨进程锁内 RMW（锁被其他进程持有时 fail-fast，工具错误回喂模型可重试）
    const created = updateCrons(context.workspaceRoot, (crons) => {
      crons.push(entry)
      return true
    })
    if (created === undefined) throw new Error('Cron registry is being written by another process; try again shortly')
    const nextRun = (() => {
      try {
        return new Cron(effectiveSchedule).nextRun()?.toLocaleString() ?? ''
      } catch {
        return ''
      }
    })()
    const runSemantics = entry.maxRuns === 1 ? 'Runs ONCE, then auto-pauses' : entry.maxRuns != null ? `Runs up to ${entry.maxRuns} times, then auto-pauses` : 'Recurring until paused or deleted'
    return `Scheduled task created: ${entry.id}\nTitle: ${entry.title}\nSchedule: ${effectiveSchedule}\nRuns: ${runSemantics}\nPrompt: ${prompt}\nWrite access: ${entry.writeAccess}\nNext run: ${nextRun}\nSynced to desktop Scheduled Tasks view. Use CronList to inspect, CronDelete to remove.\nNEXUS-CRON-CARD ${JSON.stringify({ id: entry.id, title: entry.title, schedule: entry.schedule })}`
  },
}

// ============ CronList ============
export const cronListTool: AgentTool = {
  name: 'CronList',
  aliases: ['cron_list'],
  description: 'List all scheduled cron tasks (id, title, schedule, paused status, prompt).',
  searchHint: 'list scheduled cron tasks reminders',
  isReadOnly: () => true,
  maxResultSizeChars: 5_000,
  parameters: z.object({}),
  execute: async (_args: Record<string, never>, context) => {
    const scope = await cronSessionWorkspace?.(context.sessionId ?? '', context.workspaceRoot)
    const crons = loadCrons(context.workspaceRoot).filter(c => !scope || scope.membership(c.id, c.workspaceId) === 'own')
    if (crons.length === 0) return 'No scheduled tasks.'
    return crons
      .map((c) => `${c.id} [${c.schedule}] ${c.title ? `"${c.title}" ` : ''}${c.paused ? '(PAUSED) ' : ''}${c.maxRuns != null ? `(runs ${c.runCount ?? 0}/${c.maxRuns}${c.maxRuns === 1 ? ', one-time' : ''}) ` : ''}(created ${c.createdAt}${c.lastFiredAt ? `, last fired ${c.lastFiredAt}` : ''})\n  prompt: ${c.prompt}`)
      .join('\n\n')
  },
}

// ============ CronDelete ============
export const cronDeleteTool: AgentTool = {
  name: 'CronDelete',
  aliases: ['cron_delete'],
  description: 'Delete a scheduled cron task by its id.',
  searchHint: 'delete scheduled cron task remove cancel',
  isReadOnly: () => false,
  requiresApproval: () => false,
  maxResultSizeChars: 2_000,
  parameters: z.object({
    id: z.string().describe('The cron task id returned by CronCreate or CronList'),
  }),
  execute: async ({ id }: { id: string }, context) => {
    const scope = await cronSessionWorkspace?.(context.sessionId ?? '', context.workspaceRoot)
    let remaining = 0
    const removed = updateCrons(context.workspaceRoot, (crons) => {
      const idx = crons.findIndex((c) => c.id === id)
      if (idx < 0 || (scope && scope.membership(id, crons[idx].workspaceId) !== 'own')) return false
      crons.splice(idx, 1)
      remaining = crons.filter(c => !scope || scope.membership(c.id, c.workspaceId) === 'own').length
      return true
    })
    if (removed === undefined) throw new Error('Cron registry is being written by another process; try again shortly')
    if (removed === false) throw new Error(`Cron task not found: ${id}. Use CronList to see existing tasks.`)
    return `Deleted scheduled task ${id}. Remaining: ${remaining}.`
  },
}

// ============ CronUpdate ============
export const cronUpdateTool: AgentTool = {
  name: 'CronUpdate',
  aliases: ['cron_update'],
  description:
    'Update an existing scheduled cron task (new title, prompt, schedule, run quota, or paused state). Omitted fields keep their current values. Setting maxRuns resets the run counter to 0 (fresh quota); for a task already auto-paused as completed, also pass paused:false to re-arm it.',
  searchHint: 'update scheduled cron task reschedule pause resume',
  isReadOnly: () => false,
  requiresApproval: () => false,
  maxResultSizeChars: 3_000,
  parameters: z.object({
    id: z.string().describe('The cron task id to update'),
    title: z.string().optional().describe('New title for the task'),
    prompt: z.string().optional().describe('New prompt'),
    schedule: z.string().optional().describe('New 5-field cron schedule'),
    maxRuns: z.number().int().optional().describe('New total scheduled runs before auto-pause (1 = one-time). Resets the run counter to 0.'),
    paused: z.boolean().optional().describe('Pause (true) or resume (false) this scheduled task'),
  }),
  execute: async ({ id, title, prompt, schedule, maxRuns, paused }: { id: string; title?: string; prompt?: string; schedule?: string; maxRuns?: number; paused?: boolean }, context) => {
    const scope = await cronSessionWorkspace?.(context.sessionId ?? '', context.workspaceRoot)
    const updated = updateCrons(context.workspaceRoot, (crons) => {
      const entry = crons.find((c) => c.id === id)
      if (!entry || (scope && scope.membership(id, entry.workspaceId) !== 'own')) return false
      if (title !== undefined) entry.title = title.trim()
      if (schedule !== undefined) {
        const invalid = validateCronSchedule(schedule)
        if (invalid) throw new Error(invalid)
        const changed = entry.schedule !== schedule
        entry.schedule = schedule
        // P3③（用户拍板）：改节奏且未显式传 title → 标题重写为新节奏描述，防标题失真
        if (changed && title === undefined) entry.title = cadenceLabel(schedule)
      }
      if (prompt !== undefined) entry.prompt = prompt.trim()
      // 显式设置 maxRuns = 重新定义配额：计数归零（否则已完成的任务恢复后一次即再停）
      if (maxRuns !== undefined) {
        const clamped = clampMaxRuns(maxRuns)
        if (clamped === undefined) throw new Error(`maxRuns must be an integer in [${CRON_MAX_RUNS_BOUNDS[0]}, ${CRON_MAX_RUNS_BOUNDS[1]}]`)
        entry.maxRuns = clamped
        entry.runCount = 0
      }
      if (paused !== undefined) entry.paused = paused
      return entry
    })
    if (updated === undefined) throw new Error('Cron registry is being written by another process; try again shortly')
    if (updated === false) throw new Error(`Cron task not found: ${id}. Use CronList to see existing tasks.`)
    return `Updated scheduled task ${id}.\nTitle: ${updated.title || '(untitled)'}\nSchedule: ${updated.schedule}\nRuns: ${updated.maxRuns != null ? `${updated.runCount ?? 0}/${updated.maxRuns}` : 'recurring'}\nStatus: ${updated.paused ? 'PAUSED' : 'ACTIVE'}\nPrompt: ${updated.prompt}`
  },
}
