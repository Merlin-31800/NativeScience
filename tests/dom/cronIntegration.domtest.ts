import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  cronCreateTool,
  cronListTool,
  cronUpdateTool,
  cronDeleteTool,
  checkAndFire,
  loadCrons,
  saveCrons,
  registerCronRunner,
  releaseCronFireLock,
  stopCronRunner,
  CronEntry
} from '../../src/main/agent/tools/cronTools'

describe('End-to-End Scheduled Tasks & Agent Tool Integration (端到端集成测试)', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cron-e2e-'))
  })

  afterEach(() => {
    stopCronRunner()
    try {
      fs.rmSync(tempDir, { recursive: true, force: true })
    } catch {}
  })

  const ctx = (workspace: string) => ({ workspaceRoot: workspace }) as any

  it('Agent Tool → Disk File (.nexus/crons.json) → UI IPC Read 完整闭环', async () => {
    // 1. Agent 调用 CronCreate 工具创建定时任务
    const createResult = await cronCreateTool.execute(
      {
        title: '每日技术简报',
        prompt: '汇总本周 GitHub Trending 与 AI 资讯',
        schedule: '0 9 * * 1-5',
        category: 'daily'
      },
      ctx(tempDir)
    )

    expect(createResult).toContain('Scheduled task created:')
    expect(createResult).toContain('每日技术简报')
    expect(createResult).toContain('0 9 * * 1-5')

    // 2. 验证磁盘文件真实写入
    const cronsOnDisk = loadCrons(tempDir)
    expect(cronsOnDisk.length).toBe(1)
    const task = cronsOnDisk[0]
    expect(task.title).toBe('每日技术简报')
    expect(task.prompt).toBe('汇总本周 GitHub Trending 与 AI 资讯')
    expect(task.schedule).toBe('0 9 * * 1-5')
    expect(task.paused).toBe(false)
    expect(task.category).toBe('daily')

    // 3. Agent 调用 CronList 查看任务列表
    const listResult = await cronListTool.execute({}, ctx(tempDir))
    expect(listResult).toContain(task.id)
    expect(listResult).toContain('每日技术简报')
    expect(listResult).toContain('0 9 * * 1-5')

    // 4. 模拟桌面 UI 通过 IPC cron:save 更新任务状态（例如暂停任务）
    task.paused = true
    saveCrons(tempDir, [task])

    // 5. Agent 再次调用 CronList，应显示 PAUSED 状态
    const listPausedResult = await cronListTool.execute({}, ctx(tempDir))
    expect(listPausedResult).toContain('(PAUSED)')

    // 6. Agent 调用 CronUpdate 恢复任务并修改周期
    const updateResult = await cronUpdateTool.execute(
      {
        id: task.id,
        title: '每日技术简报与依赖巡检',
        schedule: '30 8 * * 1-5',
        paused: false
      },
      ctx(tempDir)
    )

    expect(updateResult).toContain('Updated scheduled task')
    expect(updateResult).toContain('ACTIVE')
    expect(updateResult).toContain('30 8 * * 1-5')

    const updatedOnDisk = loadCrons(tempDir)
    expect(updatedOnDisk[0].title).toBe('每日技术简报与依赖巡检')
    expect(updatedOnDisk[0].schedule).toBe('30 8 * * 1-5')
    expect(updatedOnDisk[0].paused).toBe(false)

    // 7. Agent 调用 CronDelete 删除任务
    const deleteResult = await cronDeleteTool.execute({ id: task.id }, ctx(tempDir))
    expect(deleteResult).toContain(`Deleted scheduled task ${task.id}`)
    expect(loadCrons(tempDir).length).toBe(0)
  })

  it('后台定时轮询引擎：暂停旁路与到期触发端到端校验', async () => {
    // 构造一个每分钟都匹配的 Cron 任务 (* * * * *)
    const testTask: CronEntry = {
      id: 'cron-e2e-trigger',
      title: '心跳触发检查',
      prompt: '执行心跳健康检测',
      schedule: '* * * * *',
      createdAt: new Date().toISOString(),
      paused: false
    }
    saveCrons(tempDir, [testTask])

    let triggeredPrompts: string[] = []
    registerCronRunner(tempDir, async (prompt, _schedule, _entry, token) => {
      triggeredPrompts.push(prompt)
      // This fixture completes synchronously; release the handed-off token as
      // the host would when the run reaches a terminal state.
      releaseCronFireLock(token)
    })

    // 第一次触发轮询
    const firedFirst = await checkAndFire(tempDir)
    expect(firedFirst).toEqual(['cron-e2e-trigger'])
    expect(triggeredPrompts).toEqual(['执行心跳健康检测'])

    // 验证磁盘写入了 lastFiredAt
    const firedCrons = loadCrons(tempDir)
    expect(firedCrons[0].lastFiredAt).toBeDefined()

    // 55秒去重检查：同分钟内不重复触发
    const firedDuplicate = await checkAndFire(tempDir)
    expect(firedDuplicate).toEqual([])
    expect(triggeredPrompts.length).toBe(1)

    // 模拟重置时间戳但将任务设为暂停 (paused = true)
    firedCrons[0].lastFiredAt = new Date(Date.now() - 120_000).toISOString()
    firedCrons[0].paused = true
    saveCrons(tempDir, firedCrons)

    // 触发轮询：暂停状态下即使已到期也严禁触发
    const firedPaused = await checkAndFire(tempDir)
    expect(firedPaused).toEqual([])
    expect(triggeredPrompts.length).toBe(1)

    // 恢复任务 (paused = false)
    firedCrons[0].paused = false
    saveCrons(tempDir, firedCrons)

    // 再次触发轮询：恢复后正常触发
    const firedResumed = await checkAndFire(tempDir)
    expect(firedResumed).toEqual(['cron-e2e-trigger'])
    expect(triggeredPrompts.length).toBe(2)
  })
})
