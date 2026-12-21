/**
 * AUTO-001（Batch B，2026-11-06）：一次性/有限次任务语义。
 * - accountScheduledFire 计数与自动停用（单元）
 * - CronCreate delayMinutes/maxRuns 参数面（host 换算 pinned cron，非法值报错不静默回落）
 * - CronUpdate maxRuns 重置计数
 * - checkAndFire 真实入口：受理计数、达上限自动暂停、暂停后不再触发（集成，进程内）
 * - 渲染层 cronHelper once 换算/反解（纯函数）
 */
import { describe, expect, it, afterEach } from 'bun:test'
import * as fs from 'fs'
import * as path from 'path'
import {
  accountScheduledFire,
  checkAndFire,
  cronCreateTool,
  cronUpdateTool,
  loadCrons,
  pinnedCronForDelay,
  releaseCronFireLock,
  registerCronRunner,
  stopCronRunner,
  validateCronSchedule,
  missedOneShotAt,
  automationTxnFile,
  reconcileAutomationTransactions,
  recordMissedOneShotTransaction,
  type CronEntry,
} from '../src/main/agent/tools/cronTools'
import { clampMaxRuns } from '../src/shared/cronLimits'
import { buildCronFromConfig, parseOnceCron, nextDateForTime } from '../src/renderer/src/utils/cronHelper'

const ws = path.join(import.meta.dir, '.tmp', 'cron-once-finite')

/** 夹具直写文件（不走 updateCrons）：锁忙会让 updateCrons 静默返回 undefined，夹具不确定性坑（见 cronFireLock.test.ts） */
function seed(root: string, entry: Partial<CronEntry> & { id: string }): void {
  const e: CronEntry = {
    id: entry.id,
    title: entry.id,
    prompt: 'p',
    schedule: entry.schedule ?? '* * * * *',
    createdAt: new Date().toISOString(),
    ...entry
  }
  fs.mkdirSync(path.join(root, '.nexus'), { recursive: true })
  fs.writeFileSync(path.join(root, '.nexus', 'crons.json'), JSON.stringify({ crons: [e] }, null, 2))
}
const ctx = (root: string) => ({ workspaceRoot: root } as any)
const create = async (args: Record<string, unknown>, root = ws) => cronCreateTool.execute(args as any, ctx(root))

afterEach(() => {
  stopCronRunner()
  fs.rmSync(ws, { recursive: true, force: true })
})

// ============ accountScheduledFire 单元 ============
describe('accountScheduledFire — 计数与自动停用', () => {
  it('maxRuns=1：一次受理即停用，reason 标注一次性', () => {
    const e = { id: 'x', schedule: '* * * * *', maxRuns: 1 } as CronEntry
    accountScheduledFire(e, '2026-11-06T10:00:00.000Z')
    expect(e.runCount).toBe(1)
    expect(e.lastFiredAt).toBe('2026-11-06T10:00:00.000Z')
    expect(e.paused).toBe(true)
    expect(e.disabledReason).toContain('一次性')
  })

  it('maxRuns=3：第三次才停用', () => {
    const e = { id: 'x', schedule: '* * * * *', maxRuns: 3 } as CronEntry
    accountScheduledFire(e, 'a')
    expect(e.paused).toBeFalsy()
    accountScheduledFire(e, 'b')
    expect(e.paused).toBeFalsy()
    expect(e.runCount).toBe(2)
    accountScheduledFire(e, 'c')
    expect(e.runCount).toBe(3)
    expect(e.paused).toBe(true)
    expect(e.disabledReason).toContain('3 次')
  })

  it('无 maxRuns：永不自动停用（存量行为不变）', () => {
    const e = { id: 'x', schedule: '* * * * *' } as CronEntry
    for (let i = 0; i < 5; i++) accountScheduledFire(e, `t${i}`)
    expect(e.runCount).toBe(5)
    expect(e.paused).toBeFalsy()
    expect(e.disabledReason).toBeUndefined()
  })
})

// ============ clampMaxRuns ============
describe('clampMaxRuns', () => {
  it('非法/缺省 → undefined（无限循环）；合法钳制 [1,1000]', () => {
    for (const v of [undefined, null, 0, -3, NaN, '', 'abc']) {
      expect(clampMaxRuns(v as any)).toBeUndefined()
    }
    expect(clampMaxRuns(1)).toBe(1)
    expect(clampMaxRuns('7')).toBe(7)
    expect(clampMaxRuns(99_999)).toBe(1000)
  })
})

// ============ CronCreate 参数面 ============
describe('CronCreate — delayMinutes/maxRuns（AUTO-001）', () => {
  it('delayMinutes=30 → host 换算 pinned cron + maxRuns=1（模型不经手时钟）', async () => {
    await create({ prompt: 'p', delayMinutes: 30 })
    const e = loadCrons(ws)[0]
    const fields = e.schedule.trim().split(/\s+/)
    expect(fields).toHaveLength(5)
    expect(fields[4]).toBe('*')
    expect(fields.slice(0, 4).every((f) => /^\d+$/.test(f))).toBe(true)
    expect(validateCronSchedule(e.schedule)).toBeNull()
    expect(e.maxRuns).toBe(1)
    // 目标时刻 ∈ [now+29min, now+32min]（ceil 取整的容差窗）
    const [minF, hourF, domF, monF] = fields.map(Number)
    const t = new Date()
    t.setMonth(monF - 1, domF)
    t.setHours(hourF, minF, 0, 0)
    const diffMin = (t.getTime() - Date.now()) / 60_000
    expect(diffMin).toBeGreaterThanOrEqual(29)
    expect(diffMin).toBeLessThanOrEqual(32)
  })

  it('pinnedCronForDelay 向上取整：绝不早于 now+delay', () => {
    const from = new Date(2026, 10, 6, 10, 15, 30, 500)
    const [minF, hourF, domF, monF] = pinnedCronForDelay(30, from).split(/\s+/).map(Number)
    const target = new Date(2026, monF - 1, domF, hourF, minF, 0, 0)
    expect(target.getTime()).toBeGreaterThanOrEqual(from.getTime() + 30 * 60_000)
    expect(target.getTime() - (from.getTime() + 30 * 60_000)).toBeLessThan(60_000)
  })

  it('maxRuns=1（绝对时间一次性）与 maxRuns=3（有限次）落盘', async () => {
    await create({ prompt: 'p', schedule: '0 9 * * *', maxRuns: 1 })
    await create({ prompt: 'p', schedule: '0 9 * * *', maxRuns: 3 })
    const [a, b] = loadCrons(ws)
    expect(a.maxRuns).toBe(1)
    expect(b.maxRuns).toBe(3)
  })

  it('互斥/非法值报错，不静默回落（回落=无限循环是最坏语义）', async () => {
    await expect(create({ prompt: 'p', schedule: '0 9 * * *', delayMinutes: 30 })).rejects.toThrow(/not both/)
    await expect(create({ prompt: 'p' })).rejects.toThrow(/schedule/)
    await expect(create({ prompt: 'p', delayMinutes: 0 })).rejects.toThrow(/delayMinutes/)
    await expect(create({ prompt: 'p', delayMinutes: 30, maxRuns: 2 })).rejects.toThrow(/one-time/)
    await expect(create({ prompt: 'p', schedule: '0 9 * * *', maxRuns: 0 })).rejects.toThrow(/maxRuns/)
    expect(loadCrons(ws)).toHaveLength(0)
  })
})

// ============ CronUpdate maxRuns ============
describe('CronUpdate — maxRuns 重置计数', () => {
  it('显式设置 maxRuns → 计数归零（重新定义配额）', async () => {
    seed(ws, { id: 'u1', schedule: '0 9 * * *', maxRuns: 2, runCount: 2, paused: true, disabledReason: '已完成 2 次执行，自动停用' })
    await cronUpdateTool.execute({ id: 'u1', maxRuns: 5 } as any, ctx(ws))
    const e = loadCrons(ws)[0]
    expect(e.maxRuns).toBe(5)
    expect(e.runCount).toBe(0)
  })

  it('非法 maxRuns 报错', async () => {
    seed(ws, { id: 'u2', schedule: '0 9 * * *' })
    await expect(cronUpdateTool.execute({ id: 'u2', maxRuns: 0 } as any, ctx(ws))).rejects.toThrow(/maxRuns/)
  })
})

// ============ checkAndFire 真实入口（进程内集成） ============
describe('checkAndFire — 一次性/有限次停止语义（真实入口）', () => {
  it('一次性任务错过目标分钟后记录 skipped 并自动停用，不进入下一年重复执行', async () => {
    const target = new Date(Date.now() - 60_000)
    const schedule = `${target.getMinutes()} ${target.getHours()} * * *`
    seed(ws, { id: 'missed-once', schedule, maxRuns: 1, createdAt: new Date(Date.now() - 120_000).toISOString() })
    expect(missedOneShotAt(loadCrons(ws)[0], new Date())).not.toBeNull()
    let callbackCount = 0
    let recordedRun: any = null
    registerCronRunner(ws, async () => { callbackCount++ }, run => { recordedRun = run })
    expect(await checkAndFire(ws)).toEqual([])
    expect(callbackCount).toBe(0)
    const entry = loadCrons(ws)[0]
    expect(entry.paused).toBe(true)
    expect(entry.disabledReason).toContain('错过')
    const runs = require('../src/main/agent/tools/cronRuns').loadRuns(ws, 'missed-once')
    expect(runs).toHaveLength(1)
    expect(runs[0].status).toBe('skipped')
    expect(runs[0].scheduledAt).toBeTruthy()
    expect(recordedRun?.runId).toBe(runs[0].runId)
    expect(fs.existsSync(automationTxnFile(ws))).toBe(false)
  })

  it('跨文件事务可在 Host 重启时幂等恢复', () => {
    const target = new Date(Date.now() - 60_000)
    const schedule = `${target.getMinutes()} ${target.getHours()} * * *`
    seed(ws, { id: 'txn-once', schedule, maxRuns: 1, createdAt: new Date(Date.now() - 120_000).toISOString() })
    const run = recordMissedOneShotTransaction(ws, 'txn-once', target.toISOString(), new Date())
    expect(run?.status).toBe('skipped')
    expect(loadCrons(ws)[0].paused).toBe(true)
    expect(fs.existsSync(automationTxnFile(ws))).toBe(false)
    expect(reconcileAutomationTransactions(ws)).toEqual([])
  })

  it('当前分钟仍在执行窗口时不误判为 missed', () => {
    const now = new Date()
    const entry: CronEntry = {
      id: 'current-window', prompt: 'p', schedule: `${now.getMinutes()} ${now.getHours()} * * *`,
      createdAt: new Date(now.getTime() - 120_000).toISOString(), maxRuns: 1
    }
    expect(missedOneShotAt(entry, now)).toBeNull()
  })

  it('maxRuns=1：触发一次 → runCount=1 + 自动暂停；下个 tick 不再触发', async () => {
    seed(ws, { id: 'once1', schedule: '* * * * *', maxRuns: 1 })
    registerCronRunner(ws, async (_p, _s, _e, token) => {
      if (token) releaseCronFireLock(token)
    })
    expect(await checkAndFire(ws)).toEqual(['once1'])
    const e = loadCrons(ws).find((c) => c.id === 'once1')!
    expect(e.runCount).toBe(1)
    expect(e.lastFiredAt).toBeTruthy()
    expect(e.paused).toBe(true)
    expect(e.disabledReason).toContain('一次性')
    expect(await checkAndFire(ws)).toEqual([]) // 已停用：不再受理
  })

  it('maxRuns=2：第一次不停用，第二次停用', async () => {
    seed(ws, { id: 'fin2', schedule: '* * * * *', maxRuns: 2 })
    registerCronRunner(ws, async (_p, _s, _e, token) => {
      if (token) releaseCronFireLock(token)
    })
    expect(await checkAndFire(ws)).toEqual(['fin2'])
    const after1 = loadCrons(ws).find((c) => c.id === 'fin2')!
    expect(after1.runCount).toBe(1)
    expect(after1.paused).toBeFalsy()
    // 绕过 55s 去重：把 lastFiredAt 拨回 2 分钟前，同分钟内第二次受理
    fs.writeFileSync(
      path.join(ws, '.nexus', 'crons.json'),
      JSON.stringify({ crons: [{ ...after1, lastFiredAt: new Date(Date.now() - 120_000).toISOString() }] }, null, 2)
    )
    expect(await checkAndFire(ws)).toEqual(['fin2'])
    const after2 = loadCrons(ws).find((c) => c.id === 'fin2')!
    expect(after2.runCount).toBe(2)
    expect(after2.paused).toBe(true)
    expect(after2.disabledReason).toContain('2 次')
  })

  it('无 maxRuns（存量任务）：触发照旧、不自动停用', async () => {
    seed(ws, { id: 'legacy', schedule: '* * * * *' })
    registerCronRunner(ws, async (_p, _s, _e, token) => {
      if (token) releaseCronFireLock(token)
    })
    expect(await checkAndFire(ws)).toEqual(['legacy'])
    const e = loadCrons(ws).find((c) => c.id === 'legacy')!
    expect(e.runCount).toBe(1)
    expect(e.paused).toBeFalsy()
  })
})

// ============ 渲染层 cronHelper once 换算/反解 ============
describe('cronHelper — once 换算与反解', () => {
  it('buildCronFromConfig：once + date/time → pinned cron（分 时 日 月 *）', () => {
    const cron = buildCronFromConfig({ frequency: 'once', time: '09:00', date: '2026-11-07', weekdays: [1], dayOfMonth: 1 })
    expect(cron).toBe('0 9 7 11 *')
    expect(validateCronSchedule(cron)).toBeNull()
  })

  it('buildCronFromConfig：once 缺 date → 按 time 推算最近一次', () => {
    const cron = buildCronFromConfig({ frequency: 'once', time: '23:00', weekdays: [1], dayOfMonth: 1 })
    const [d, m] = cron.split(/\s+/).slice(2, 4).map(Number)
    const expected = nextDateForTime('23:00')
    expect(`${expected.slice(5, 7)}-${expected.slice(8, 10)}`).toBe(`${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`)
  })

  it('parseOnceCron：pinned 形态反解出 date/time；非 pinned 返回 null', () => {
    const once = parseOnceCron('30 14 20 11 *', new Date(2026, 10, 6))
    expect(once).not.toBeNull()
    expect(once!.time).toBe('14:30')
    expect(once!.date).toMatch(/^\d{4}-11-20$/)
    expect(parseOnceCron('0 9 * * *')).toBeNull()
    expect(parseOnceCron('*/5 * * * *')).toBeNull()
    expect(parseOnceCron('bad')).toBeNull()
  })

  it('nextDateForTime：今天未到 → 今天；已过 → 明天（确定性 from）', () => {
    const from = new Date(2026, 10, 6, 10, 0, 0, 0)
    expect(nextDateForTime('09:00', from)).toBe('2026-11-07')
    expect(nextDateForTime('23:00', from)).toBe('2026-11-06')
  })
})

// ============ 成功收割 × 完成停用交互（真实窗口验收发现的缺陷回归） ============
describe('recordFailureStreak × 完成停用 — disabledReason 不被成功收割清除', () => {
  const fs = require('fs')
  const os = require('os')
  const path = require('path')
  const { recordFailureStreak } = require('../src/main/agent/tools/cronRuns')
  const load = (root: string): CronEntry[] => JSON.parse(fs.readFileSync(path.join(root, '.nexus', 'crons.json'), 'utf-8')).crons
  const save = (root: string, crons: CronEntry[]): void => {
    fs.mkdirSync(path.join(root, '.nexus'), { recursive: true })
    fs.writeFileSync(path.join(root, '.nexus', 'crons.json'), JSON.stringify({ crons }), 'utf-8')
  }

  it('完成停用（paused+一次性 reason）+ 成功收割 → 原因保留、paused 保留', () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-once-harvest-'))
    try {
      save(ws, [{ id: 'x', prompt: 'p', schedule: '* * * * *', createdAt: new Date().toISOString(), maxRuns: 1, runCount: 1, paused: true, disabledReason: '一次性任务已执行，自动停用' }])
      recordFailureStreak(ws, 'x', true, load, save)
      const e = load(ws)[0]
      expect(e.paused).toBe(true)
      expect(e.disabledReason).toContain('一次性任务已执行')
    } finally {
      fs.rmSync(ws, { recursive: true, force: true })
    }
  })

  it('非停用条目 + 成功收割 → 陈旧失败原因仍被清除（原语义不回归）', () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-once-harvest-'))
    try {
      save(ws, [{ id: 'y', prompt: 'p', schedule: '* * * * *', createdAt: new Date().toISOString(), disabledReason: '连续失败 5 次，已自动暂停' }])
      recordFailureStreak(ws, 'y', true, load, save)
      const e = load(ws)[0]
      expect(e.paused).toBeFalsy()
      expect(e.disabledReason).toBeUndefined()
    } finally {
      fs.rmSync(ws, { recursive: true, force: true })
    }
  })
})

// ============ 忙跳过回冲（P2-3）：零执行不得消耗配额 ============
describe('revertSkippedFire — 忙跳过回冲', () => {
  const fs = require('fs')
  const os = require('os')
  const path = require('path')
  const { revertSkippedFire } = require('../src/main/agent/tools/cronTools')
  const load = (root: string): CronEntry[] => JSON.parse(fs.readFileSync(path.join(root, '.nexus', 'crons.json'), 'utf-8')).crons
  const save = (root: string, crons: CronEntry[]): void => {
    fs.mkdirSync(path.join(root, '.nexus'), { recursive: true })
    fs.writeFileSync(path.join(root, '.nexus', 'crons.json'), JSON.stringify({ crons }), 'utf-8')
  }
  const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-once-revert-'))
  const fin = (over: Partial<CronEntry>): CronEntry[] => [
    { id: 'r', prompt: 'p', schedule: '* * * * *', createdAt: new Date().toISOString(), maxRuns: 1, runCount: 1, paused: true, disabledReason: '一次性任务已执行，自动停用', ...over }
  ]

  it('受理即停用 + 忙跳过回冲 → 计数归零、解除停用（重新武装）', () => {
    const ws = tmp()
    try {
      save(ws, fin({}))
      revertSkippedFire(ws, 'r')
      const e = load(ws)[0]
      expect(e.runCount).toBe(0)
      expect(e.paused).toBeFalsy()
      expect(e.disabledReason).toBeUndefined()
    } finally {
      fs.rmSync(ws, { recursive: true, force: true })
    }
  })

  it('失败自动暂停（reason=自动暂停）不被回冲解除', () => {
    const ws = tmp()
    try {
      save(ws, fin({ maxRuns: 3, runCount: 2, disabledReason: '连续失败 5 次，已自动暂停' }))
      revertSkippedFire(ws, 'r')
      const e = load(ws)[0]
      expect(e.runCount).toBe(1)
      expect(e.paused).toBe(true) // 失败停用语义保留
      expect(e.disabledReason).toContain('自动暂停')
    } finally {
      fs.rmSync(ws, { recursive: true, force: true })
    }
  })

  it('无 maxRuns（存量任务）/ 条目不存在 → 无操作不抛错', () => {
    const ws = tmp()
    try {
      save(ws, [{ id: 'legacy', prompt: 'p', schedule: '* * * * *', createdAt: new Date().toISOString(), runCount: 4 }])
      revertSkippedFire(ws, 'legacy')
      expect(load(ws)[0].runCount).toBe(4)
      revertSkippedFire(ws, 'ghost')
      expect(load(ws)).toHaveLength(1)
    } finally {
      fs.rmSync(ws, { recursive: true, force: true })
    }
  })
})

// ============ P3①②③④ 收敛回归（2026-11-06 原始 PR 缺陷收尾批） ============
describe('P3① — 默认产出目录去硬编码', () => {
  it('DEFAULT_CRON_OUTPUT_DIR 为工作区相对路径 outputs', () => {
    const { DEFAULT_CRON_OUTPUT_DIR } = require('../src/main/agent/tools/cronTools')
    expect(DEFAULT_CRON_OUTPUT_DIR).toBe('outputs')
    expect(require('path').isAbsolute(DEFAULT_CRON_OUTPUT_DIR)).toBe(false)
  })
})

describe('P3③④ — cadenceLabel 与 title 节奏语义', () => {
  const { cadenceLabel } = require('../src/main/agent/tools/cronTools')
  const os = require('os')
  const fs = require('fs')
  const path = require('path')
  it('各节奏形态人话描述', () => {
    expect(cadenceLabel('0 9 * * *')).toBe('每天 09:00')
    expect(cadenceLabel('30 8 * * 1-5')).toBe('周一、周二、周三、周四、周五 08:30')
    expect(cadenceLabel('0 20 * * 0')).toBe('周日 20:00')
    expect(cadenceLabel('0 9 7 3 *')).toBe('每年 03月07日 09:00') // N3：dom+mon 双钉标题只描述节奏，一次性/循环由 maxRuns 表达
    expect(cadenceLabel('0 9 7 * *')).toBe('每月 7 日 09:00')
    expect(cadenceLabel('15 * * * *')).toBe('每小时第 15 分')
    expect(cadenceLabel('0 9 7 11 *')).toBe('每年 11月07日 09:00')
    expect(cadenceLabel('* * * * *')).toBe('每分钟')
    expect(cadenceLabel('*/5 * * * *')).toBe('每 5 分钟')
    expect(cadenceLabel('0 */6 * * *')).toBe('0 */6 * * *') // 小时步长：原样回显
    expect(cadenceLabel('*/7 9 * * *')).toBe('*/7 9 * * *') // 固定小时+分钟步长：原样回显（语义不推断）
  })

  it('CronUpdate 改 schedule 且未传 title → 标题重写为新节奏描述；显式 title 不被覆盖', async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-p3-title-'))
    try {
      seed(ws, { id: 't1', schedule: '0 9 * * *', title: '每天 09:00' })
      await cronUpdateTool.execute({ id: 't1', schedule: '0 20 * * 5' } as any, ctx(ws))
      const loadLocal = (root: string) => JSON.parse(fs.readFileSync(path.join(root, '.nexus', 'crons.json'), 'utf-8')).crons
      expect(loadLocal(ws)[0].title).toBe('周五 20:00')
      seed(ws, { id: 't2', schedule: '0 9 * * *', title: '每天 09:00' })
      await cronUpdateTool.execute({ id: 't2', schedule: '0 20 * * 5', title: '周五晚汇报' } as any, ctx(ws))
      expect(loadLocal(ws).find((c) => c.id === 't2').title).toBe('周五晚汇报') // 显式 title 优先
    } finally {
      fs.rmSync(ws, { recursive: true, force: true })
    }
  })

  it('CronCreate title 缺省 = 节奏描述：指令片段（不再裸 slice）', async () => {
    await create({ prompt: '生成一份很长的项目更新报告内容省略', schedule: '0 9 * * 1-5' })
    const e = loadCrons(ws).at(-1)!
    expect(e.title).toBe('周一、周二、周三、周四、周五 09:00：' + '生成一份很长的项目更新报告内容省略'.slice(0, 24))
    expect(e.title).toContain('09:00')
  })

  it('P3② — cronCreateTool 不再携带死参数 requiresApproval（审批由 PermissionEngine 承接）', () => {
    expect((cronCreateTool as any).requiresApproval).toBeUndefined()
  })
})
