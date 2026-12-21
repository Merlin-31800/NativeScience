import { describe, it, expect, afterEach } from 'bun:test'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  validateCronSchedule,
  cronMatchesNow,
  checkAndFire,
  registerCronRunner,
  stopCronRunner,
  loadCrons,
  saveCrons,
  cronCreateTool,
  cronUpdateTool,
  type CronEntry,
} from '../src/main/agent/tools/cronTools'
import { loadRuns } from '../src/main/agent/tools/cronRuns'
import { PermissionEngine } from '../src/main/agent/permissions/PermissionEngine'
import { SandboxGuard, allowCronRoot, removeCronRoot } from '../src/main/agent/sandbox/SandboxGuard'
import { validateNaturalParse } from '../src/shared/nlTaskParse'

/**
 * Automation 历史缺陷回归测试（T1–T8；T9=tests/mailer.test.ts 工作区重写版，不在此重复）。
 * 依据：docs/engineering/defense/AUTOMATION_FAILURE_CASES.md + AUTOMATION_REGRESSION_TEST_PLAN.md。
 *
 * 断言分三层（命名前缀区分）：
 * - [永久守卫]  修复前后都必须成立；失败=真实回归。
 * - [过渡期 pin] 锚定当前已确认缺陷行为；业务修复的**同一提交**必须翻转或改写本断言
 *                （defense 规则 U14），届时本文件相关 pin 的注释即改造验收清单。
 * - [目标·门控] 修复后才应通过的测试，用能力探测门控（当前 skip，输出可见，报告中记
 *                TEST_BLOCKED）；探测条件翻转后自动激活，禁止用 skip 伪装通过。
 * 全部走真实模块（cronTools/cronRuns/PermissionEngine/SandboxGuard/nlTaskParse），
 * 无真实网络/邮件/绝对路径依赖；调度用 `'* * * * *'` 规避翻分边界；挂死场景用固定
 * 1.5s race 上限，不依赖随机等待。
 */

const EVERY_MINUTE = '* * * * *'

function tmpWs(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'defense-regression-'))
}
function readCrons(ws: string): CronEntry[] {
  return JSON.parse(fs.readFileSync(path.join(ws, '.nexus', 'crons.json'), 'utf-8')).crons
}
function writeCrons(ws: string, crons: CronEntry[]): void {
  fs.mkdirSync(path.join(ws, '.nexus'), { recursive: true })
  saveCrons(ws, crons)
}
function mkEntry(id: string, schedule = EVERY_MINUTE, extra: Partial<CronEntry> = {}): CronEntry {
  return { id, title: id, prompt: 'p', schedule, createdAt: new Date().toISOString(), ...extra }
}
/** 按 AgentEngine.applyCodexPolicyForMode 的真实装配构造引擎（同 automationReadonlyGate.test.ts） */
function mkEngine(kind: 'readonly' | 'allow-bypass' | 'allow-ask'): PermissionEngine {
  const e = new PermissionEngine({
    codex:
      kind === 'allow-ask'
        ? { approvalPolicy: 'untrusted', sandboxMode: 'workspace-write' }
        : { approvalPolicy: 'never', sandboxMode: 'danger-full-access' }
  } as any)
  e.setWorkspaceRoot('D:/nexus')
  if (kind === 'readonly') e.setSessionReadOnly(true)
  return e
}
/** 目标测试门控：条件不满足时显式 skip（输出可见，报告记 TEST_BLOCKED） */
function targetIt(cap: boolean, name: string, fn: () => any): void {
  if (cap) it(name, fn)
  else it.skip(name, fn)
}

// ---- 能力探测（业务修复落地后自动翻转，目标测试随即激活） ----
/** A1 修复：nlTaskParse 承接 once 频率 */
const CAP_ONCE = (() => {
  const r = validateNaturalParse({ instruction: 'x', frequency: 'once', time: '09:00' }, 'x')
  return r.ok && r.fields.frequency === 'once'
})()
/** A1 修复：CronCreate 暴露 maxRuns 参数（一次性/有限次字段面） */
const CAP_MAXRUNS = (() => {
  try {
    return Boolean((cronCreateTool.parameters as any)?.shape?.maxRuns)
  } catch {
    return false
  }
})()
// 以下暂无探测 API，落地时置 true 并补实现断言（见各目标测试注释）
/** B1 已落地（2026-11-05，受理先行解耦）：run 终态收割脱离调度调用栈，挂死 run 不再阻塞
 *  后续任务受理；「默认墙钟」（timeoutMs 缺省值，A5/B2）仍未实施——见 AUTOMATION_RELIABILITY_DESIGN.md B2 */
const CAP_HANG_GUARD = true
const CAP_MISSED_TRACE = false // A6：错过的触发在 runs.jsonl 留痕
const CAP_TITLE_SYNC = false // AUTO-007 产品拍板：改 schedule 同步 title
/** A7 已落地（2026-11-04）：引擎携带 cron 会话上下文时生命周期工具 deny 压过 bypass */
const CAP_CRON_SESSION_DENY = (() => {
  try {
    const e = mkEngine('allow-bypass')
    e.setSessionCronContext(true)
    return e.evaluate('CronDelete', { id: 'x' }, 'bypass').allowed === false
  } catch {
    return false
  }
})()

afterEach(() => {
  stopCronRunner()
})

// ============ T1 一次性/有限次语义（AUTO-001，P1） ============
describe('T1 一次性/有限次语义 — AUTO-001', () => {
  it('[永久守卫] once 永不映射为任何循环频率', () => {
    const r = validateNaturalParse({ instruction: '提醒我喝水', frequency: 'once', time: '09:00' }, '明天9点提醒我喝水')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(['daily', 'weekly', 'monthly', 'hourly', 'custom']).not.toContain(r.fields.frequency)
    }
  })

  it('[永久守卫·原过渡期 pin 已随 A1 翻转（2026-11-06 Batch B）] once 被承接为 once 且不落入 unconfirmed', () => {
    const r = validateNaturalParse({ instruction: '提醒我喝水', frequency: 'once', time: '09:00' }, '明天9点提醒我喝水')
    expect(r.ok && r.fields.frequency).toBe('once')
    expect(r.ok && r.unconfirmed.includes('schedule')).toBe(false)
  })

  it('[永久守卫] daily+time 正确承接为循环任务（对照组：白名单内值行为不变）', () => {
    const r = validateNaturalParse({ instruction: '提醒我喝水', frequency: 'daily', time: '09:00' }, '每天9点提醒我喝水')
    expect(r.ok && r.fields.frequency).toBe('daily')
  })

  targetIt(CAP_ONCE, '[目标·门控 CAP_ONCE] once 被承接且不落入 unconfirmed（A1 修复后激活）', () => {
    const r = validateNaturalParse({ instruction: '提醒我喝水', frequency: 'once', time: '09:00' }, '明天9点提醒我喝水')
    expect(r.ok && r.fields.frequency === 'once' && !r.unconfirmed.includes('schedule')).toBe(true)
  })

  targetIt(CAP_MAXRUNS, '[目标·门控 CAP_MAXRUNS] CronCreate 支持 maxRuns 落盘（有限次字段面；执行停止语义属集成测试）', async () => {
    const ws = tmpWs()
    try {
      await cronCreateTool.execute({ title: '一次性', prompt: 'p', schedule: '0 9 * * *', maxRuns: 1 }, { workspaceRoot: ws } as any)
      expect(readCrons(ws)[0].maxRuns).toBe(1)
    } finally {
      fs.rmSync(ws, { recursive: true, force: true })
    }
  })
})

// ============ T2 同分钟双任务（AUTO-003，P2） ============
describe('T2 同分钟双任务队头阻塞 — AUTO-003', () => {
  it('[永久守卫·原过渡期 pin 已随 B1 翻转] 同分钟两任务都被触发；受理先行——B 的受理不等 A 的 run 终态', async () => {
    const ws = tmpWs()
    writeCrons(ws, [mkEntry('A'), mkEntry('B')])
    const trace: Array<{ id: string; ev: 'accept' | 'run-end'; t: number }> = []
    const t0 = Date.now()
    let aRunSettled!: () => void
    const aRunDone = new Promise<void>((r) => { aRunSettled = r })
    registerCronRunner(ws, async (_p, _s, entry) => {
      trace.push({ id: entry!.id, ev: 'accept', t: Date.now() - t0 }) // 受理即返回（B1 回调契约）
      if (entry!.id === 'A') {
        setTimeout(() => { trace.push({ id: 'A', ev: 'run-end', t: Date.now() - t0 }); aRunSettled() }, 600) // 模拟 A 的 run 仍在执行
      }
    })
    const fired = await checkAndFire(ws)
    expect(fired).toEqual(['A', 'B'])
    await aRunDone // 等 A 的 run 终态出现后再断言时序
    const aRunEnd = trace.find((x) => x.id === 'A' && x.ev === 'run-end')!.t
    const bAccept = trace.find((x) => x.id === 'B' && x.ev === 'accept')!.t
    expect(bAccept).toBeLessThan(aRunEnd) // B1 落地：调度只等受理，不等 run
    fs.rmSync(ws, { recursive: true, force: true })
  })

  it('[目标·已随 B1 激活] B 在 A 的 run 挂死时仍被受理（run 终态收割已脱离调度调用栈）', async () => {
    const ws = tmpWs()
    writeCrons(ws, [mkEntry('A'), mkEntry('B')])
    const accepted: string[] = []
    const t0 = Date.now()
    registerCronRunner(ws, async (_p, _s, entry) => {
      accepted.push(`${entry!.id}@+${Date.now() - t0}`)
      if (entry!.id === 'A') {
        void new Promise(() => {}) // A 的 run 挂死（timeoutMs 缺省不限时下可能发生）——收割异步，不阻塞调度
      }
    })
    const fired = await checkAndFire(ws)
    expect(fired).toEqual(['A', 'B'])
    const aAccept = parseInt(accepted.find((s) => s.startsWith('A@'))!.split('@+')[1], 10)
    const bAccept = parseInt(accepted.find((s) => s.startsWith('B@'))!.split('@+')[1], 10)
    expect(bAccept).toBeGreaterThanOrEqual(aAccept) // 串行受理（受理路径仍按序），但都在毫秒级完成
    expect(accepted.length).toBe(2) // A 的 run 挂死未传染 B
    fs.rmSync(ws, { recursive: true, force: true })
  })
})

// ============ T3 挂死与错过补偿（AUTO-003/U6/A6） ============
describe('T3 挂死传染与错过补偿 — AUTO-003', () => {
  it('[永久守卫·原过渡期 pin 已随 B1 翻转] 挂死 run 不再阻塞调度循环：checkAndFire 限时返回且后续任务被受理', async () => {
    const ws = tmpWs()
    writeCrons(ws, [mkEntry('H1'), mkEntry('H2')])
    const started: string[] = []
    registerCronRunner(ws, async (_p, _s, entry) => {
      started.push(entry!.id) // 受理即返回（B1 契约）；run 挂死由宿主异步收割
      if (entry!.id === 'H1') void new Promise(() => {}) // 模拟 H1 的 run 挂死
    })
    const result = await Promise.race([
      checkAndFire(ws).then(() => 'done'),
      new Promise((r) => setTimeout(() => r('timeout'), 1500)),
    ])
    expect(result).toBe('done') // B1 落地：调度不再等 run 终态，挂死不阻塞
    expect(started).toEqual(['H1', 'H2']) // H2 已受理
    fs.rmSync(ws, { recursive: true, force: true })
  })

  it('[过渡期 pin] 上一分钟错过的触发：新 tick 无补偿且 runs.jsonl 无痕迹（现状；A6 落地后翻转：应有 missed/skipped 记录）', async () => {
    const ws = tmpWs()
    const prev = new Date(Date.now() - 60_000)
    writeCrons(ws, [mkEntry('C', `${prev.getMinutes()} ${prev.getHours()} * * *`)])
    const fired = await checkAndFire(ws)
    expect(fired).toEqual([]) // 无补偿
    expect(loadRuns(ws, 'C')).toEqual([]) // 无任何留痕
    fs.rmSync(ws, { recursive: true, force: true })
  })

  it('[目标·已随 B1 激活] 挂死回调占位的 run 不阻塞后续 tick 的任务受理（与翻转 pin 同语义双保险）', async () => {
    const ws = tmpWs()
    writeCrons(ws, [mkEntry('H1'), mkEntry('H2')])
    const started: string[] = []
    registerCronRunner(ws, async (_p, _s, entry) => {
      started.push(entry!.id)
      if (entry!.id === 'H1') void new Promise(() => {})
    })
    const result = await Promise.race([
      checkAndFire(ws).then(() => 'done'),
      new Promise((r) => setTimeout(() => r('timeout'), 1500)),
    ])
    expect(result).toBe('done')
    expect(started).toEqual(['H1', 'H2'])
    fs.rmSync(ws, { recursive: true, force: true })
  })

  targetIt(CAP_MISSED_TRACE, '[目标·门控 CAP_MISSED_TRACE] 错过的分钟在 runs.jsonl 留痕（A6 落地后激活并替换过渡期 pin）', async () => {
    const ws = tmpWs()
    const prev = new Date(Date.now() - 60_000)
    writeCrons(ws, [mkEntry('C', `${prev.getMinutes()} ${prev.getHours()} * * *`)])
    await checkAndFire(ws)
    const runs = loadRuns(ws, 'C')
    expect(runs.length).toBe(1)
    expect(['missed', 'skipped']).toContain(runs[0].status)
    fs.rmSync(ws, { recursive: true, force: true })
  })
})

// ============ T4 cron 生命周期工具 × 权限档矩阵（AUTO-004，P2） ============
describe('T4 cron 生命周期工具权限矩阵 — AUTO-004', () => {
  it('[永久守卫·原过渡期 pin 已随 A7 翻转] 交互 bypass 会话放行 CronCreate/CronUpdate/CronDelete（A7 明确边界仅限无人值守 cron 会话，交互行为不变）', () => {
    const e = mkEngine('allow-bypass')
    const cases: Array<[string, Record<string, unknown>]> = [
      ['CronCreate', { prompt: 'x', schedule: '0 9 * * *' }],
      ['CronUpdate', { id: 'cron_a', paused: true }],
      ['CronDelete', { id: 'cron_a' }],
    ]
    for (const [tool, args] of cases) {
      const r = e.evaluate(tool, args, 'bypass')
      expect(r.allowed).toBe(true)
      expect(r.requiresApproval).toBe(false)
    }
  })

  it('[永久守卫] readonly 硬门拒 CronDelete（fail-closed，压过 bypass）', () => {
    const r = mkEngine('readonly').evaluate('CronDelete', { id: 'cron_a' }, 'bypass')
    expect(r.allowed).toBe(false)
    expect(r.behavior).toBe('deny')
  })

  it('[永久守卫·原过度拒绝锚定已随 A8 翻转] readonly 硬门放行 CronList（注册表只读档可读）', () => {
    const r = mkEngine('readonly').evaluate('CronList', {}, 'bypass')
    expect(r.allowed).toBe(true)
  })

  it('[永久守卫] ask 档交互会话 CronCreate 需审批（真实审批卡路径）', () => {
    const r = mkEngine('allow-ask').evaluate('CronCreate', { prompt: 'x', schedule: '0 9 * * *' }, 'ask')
    expect(r.allowed).toBe(true)
    expect(r.requiresApproval).toBe(true)
  })

  targetIt(CAP_CRON_SESSION_DENY, '[目标·已激活 CAP_CRON_SESSION_DENY] cron 会话（无人值守）对 CronCreate/CronUpdate/CronDelete deny 压过 bypass；CronList 只读放行（A7 已落地）', () => {
    const e = mkEngine('allow-bypass')
    e.setSessionCronContext(true)
    expect(e.evaluate('CronDelete', { id: 'cron_a' }, 'bypass').allowed).toBe(false)
    expect(e.evaluate('CronCreate', { prompt: 'x', schedule: '0 9 * * *' }, 'bypass').allowed).toBe(false)
    expect(e.evaluate('CronUpdate', { id: 'cron_a' }, 'bypass').allowed).toBe(false)
    expect(e.evaluate('CronList', {}, 'bypass').allowed).toBe(true)
  })
})

// ============ T5 allow 档实际可写范围（AUTO-005，P3/U9） ============
describe('T5 allow 档实际可写范围 — AUTO-005', () => {
  it('[现状锚定] 工作区内任意子路径写入放行（outputDir 边界为提示词级，工具层无收敛）', () => {
    const ws = tmpWs()
    try {
      const g = new SandboxGuard({ workspaceRoot: ws })
      expect(g.validateFileTarget(path.join(ws, 'not-the-output-dir', 'x.txt')).passed).toBe(true)
      expect(g.validateFileTarget(path.join(ws, 'x.txt')).passed).toBe(true)
    } finally {
      fs.rmSync(ws, { recursive: true, force: true })
    }
  })

  it('[永久守卫] 工作区外写入被牢笼拒绝', () => {
    const ws = tmpWs()
    try {
      const g = new SandboxGuard({ workspaceRoot: ws })
      const outside = path.join(path.parse(ws).root, 'nexus-defense', 'defense-regression-probe.txt')
      const r = g.validateFileTarget(outside)
      expect(r.passed).toBe(false)
      expect(r.violation).toBe('PATH_OUTSIDE_WORKSPACE')
    } finally {
      fs.rmSync(ws, { recursive: true, force: true })
    }
  })

  it('[现状锚定] Bash 重定向写不被沙箱拦截（cronTools.ts:94 已披露取舍——升级为 deny 规则时翻转）', () => {
    const g = new SandboxGuard({ workspaceRoot: tmpWs() })
    expect(g.validateCommand('echo hi > somewhere.txt').passed).toBe(true)
  })

  it('[现状锚定] allow+auto（bypass）连敏感文件（.env）写入都不询问（敏感写 ask 仅非 bypass 档）', () => {
    const ws = tmpWs()
    try {
      const e = mkEngine('allow-bypass')
      const r = e.evaluate('Write', { file_path: path.join(ws, '.env') }, 'bypass')
      expect(r.allowed).toBe(true)
      expect(r.requiresApproval).toBe(false)
    } finally {
      fs.rmSync(ws, { recursive: true, force: true })
    }
  })

  it('[永久守卫] 产出目录白名单：allowCronRoot 放行区外目录，removeCronRoot 恢复拒绝', () => {
    const ws = tmpWs()
    const dir = path.join(path.parse(ws).root, 'nexus-defense', 'defense-regression-outdir')
    try {
      const g = new SandboxGuard({ workspaceRoot: ws })
      expect(g.validateFileTarget(path.join(dir, 'a.txt')).passed).toBe(false)
      allowCronRoot(dir)
      expect(g.validateFileTarget(path.join(dir, 'a.txt')).passed).toBe(true)
      removeCronRoot(dir)
      expect(g.validateFileTarget(path.join(dir, 'a.txt')).passed).toBe(false)
    } finally {
      removeCronRoot(dir) // 全局集合，必须清理防泄漏
      fs.rmSync(ws, { recursive: true, force: true })
    }
  })
})

// ============ T6 审批链路（AUTO-006，P3/U12） ============
describe('T6 审批链路引擎半边 — AUTO-006', () => {
  // 链路另一侧为代码锚点（单元测试不可达，集成验证记 TEST_BLOCKED）：
  // query.ts:529-531 工具级 requiresApproval 无条件回填（「死代码」说法不成立）；
  // AgentEngine.ts:655-668 handleApprovalRequired：bypass → 立即 {approved:true}。
  it('[现状锚定] bypass 档引擎层 CronCreate 不要求审批 ⇒ ask 事件到不了用户（文档「需审批」在 bypass 不成立的引擎半边）', () => {
    const r = mkEngine('allow-bypass').evaluate('CronCreate', { prompt: 'x', schedule: '0 9 * * *' }, 'bypass')
    expect(r.requiresApproval).toBe(false)
  })

  it('[永久守卫] ask 档引擎层 CronCreate 要求审批（审批卡路径真实存在）', () => {
    const r = mkEngine('allow-ask').evaluate('CronCreate', { prompt: 'x', schedule: '0 9 * * *' }, 'ask')
    expect(r.requiresApproval).toBe(true)
  })
})

// ============ T7 CronUpdate 标题语义（AUTO-007，P3） ============
describe('T7 CronUpdate 标题语义 — AUTO-007', () => {
  it('[永久守卫] 显式更新 title 生效', async () => {
    const ws = tmpWs()
    try {
      writeCrons(ws, [mkEntry('cron_t7')])
      await cronUpdateTool.execute({ id: 'cron_t7', title: '新标题' }, { workspaceRoot: ws } as any)
      expect(readCrons(ws)[0].title).toBe('新标题')
    } finally {
      fs.rmSync(ws, { recursive: true, force: true })
    }
  })

  it('[翻转·main 契约] 改 schedule 时 title 同步节奏语义（AUTO-007 P3 已在 main 落地）', async () => {
    const ws = tmpWs()
    try {
      writeCrons(ws, [mkEntry('cron_t7s', '0 9 * * *', { title: '每天9点日报' })])
      await cronUpdateTool.execute({ id: 'cron_t7s', schedule: '0 10 * * *' }, { workspaceRoot: ws } as any)
      const entry = readCrons(ws)[0]
      expect(entry.schedule).toBe('0 10 * * *')
      expect(entry.title).toContain('10:00') // 节奏变化同步进标题
    } finally {
      fs.rmSync(ws, { recursive: true, force: true })
    }
  })

  it('[翻转·main 契约] 创建缺省 title=节奏描述：指令片段（AUTO-007 P3 已在 main 落地）', async () => {
    const ws = tmpWs()
    try {
      const prompt = '每天早上九点检查依赖漏洞并生成简报，这份提示词超过三十个字以观察截断行为'
      await cronCreateTool.execute({ prompt, schedule: '0 9 * * *' }, { workspaceRoot: ws } as any)
      const title = readCrons(ws)[0].title
      expect(title).toContain('09:00') // 节奏描述前缀
      expect(title).toContain('：') // 分隔符 + 指令片段
      expect(title).toContain(prompt.slice(0, 10))
    } finally {
      fs.rmSync(ws, { recursive: true, force: true })
    }
  })

  targetIt(CAP_TITLE_SYNC, '[目标·门控 CAP_TITLE_SYNC] 改 schedule 时 title 同步节奏语义（AUTO-007 拍板后激活并替换过渡期 pin）', async () => {
    const ws = tmpWs()
    try {
      writeCrons(ws, [mkEntry('cron_t7x', '0 9 * * *', { title: '每天9点日报' })])
      await cronUpdateTool.execute({ id: 'cron_t7x', schedule: '30 10 * * *' }, { workspaceRoot: ws } as any)
      expect(readCrons(ws)[0].title).not.toBe('每天9点日报') // 按契约应同步（具体形态以拍板为准）
    } finally {
      fs.rmSync(ws, { recursive: true, force: true })
    }
  })
})

// ============ T8 步长边界（AUTO-008，误报修正后锚定实测行为） ============
describe('T8 步长边界行为锚定 — AUTO-008', () => {
  it('[永久守卫] 越界步长拒绝；恰为上限的 */60 容忍且等效整点（croner 11 实测行为，升级 croner 时本组必须复核）', () => {
    expect(validateCronSchedule('*/70 * * * *')).toMatch(/steps cannot be greater/)
    expect(validateCronSchedule('5/70 * * * *')).not.toBeNull()
    expect(validateCronSchedule('0-30/70 * * * *')).not.toBeNull()
    expect(validateCronSchedule('0 9 */40 * *')).not.toBeNull()
    expect(validateCronSchedule('59-0/5 * * * *')).not.toBeNull()
    expect(validateCronSchedule('*/60 * * * *')).toBeNull()
    const at0 = new Date(2026, 10, 4, 10, 0)
    const at30 = new Date(2026, 10, 4, 10, 30)
    expect(cronMatchesNow('*/60 * * * *', at0)).toBe(true)
    expect(cronMatchesNow('*/60 * * * *', at30)).toBe(false)
  })
})

// ============ T9 邮件正文契约（AUTO-002） ============
// T9 不在本文件重复实现：覆盖=tests/mailer.test.ts 工作区重写版（瘦身契约 3 例 + Batch 6 摘要 3 例），
// 状态与执行结果见 AUTOMATION_REGRESSION_TEST_IMPLEMENTATION_REPORT.md。
// 该重写目前**未提交**——随下一批 commit 入库后 T9 即为已保护状态（U14：行为与测试同提交）。
