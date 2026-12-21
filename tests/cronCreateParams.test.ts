import { describe, it, expect } from 'bun:test'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { checkAndFire, cronCreateTool, cronDeleteTool, cronListTool, cronScope, cronUpdateTool, registerCronRunner, releaseCronFireLock, saveCrons, saveCronTask, stopCronRunner } from '../src/main/agent/tools/cronTools'
import { WorkspaceController } from '../src/main/workspaces/WorkspaceController'
import type { SessionStore } from '../src/main/session/sessionStore'
import { allowCronRoot, removeCronRoot, SandboxGuard } from '../src/main/agent/sandbox/SandboxGuard'

/**
 * Batch 6 回归：CronCreate 参数面（outputDir/邮件/护栏/写权限闸）+ 结果文本 +
 * 产出目录沙箱白名单（allowCronRoot/removeCronRoot）。
 */

function tmpWs(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-b6-'))
}
const readCrons = (ws: string) => JSON.parse(fs.readFileSync(path.join(ws, '.nexus', 'crons.json'), 'utf-8')).crons

describe('Cron workspace ownership', () => {
  async function catalog(ws: string) {
    const store = { listSessions: async () => [], getSession: async () => null } as unknown as SessionStore
    const host = new WorkspaceController(path.join(ws, 'catalog'), store, () => false)
    await host.init(ws)
    const a = (await host.snapshot()).workspaces[0]
    const { workspaces } = await host.action({ type: 'workspace.create', projectId: a.projectId, requestId: 'second' })
    return { host, a, b: workspaces[1] }
  }

  it('pins UI tasks to the selected workspace before first fire, ignoring draft IDs and rejecting conflicting updates', async () => {
    const ws = tmpWs()
    try {
      const { host, a, b } = await catalog(ws)
      const draft = { id: 'morning', prompt: 'hello', schedule: '* * * * *', createdAt: new Date().toISOString(), workspaceId: a.id }
      const selected = await host.resolveCronWorkspace(ws, 'cron-morning', b.id)
      const task = saveCronTask(ws, draft, selected)
      expect(task.workspaceId).toBe(b.id)
      expect((await host.snapshot()).sessionWorkspaces['cron-morning']).toBeUndefined()
      expect(() => saveCronTask(ws, draft, a.id)).toThrow()
      expect(readCrons(ws)[0].workspaceId).toBe(b.id)
      await host.admit('cron-morning', ws, readCrons(ws)[0].workspaceId)
      expect((await host.assertSession('cron-morning')).id).toBe(b.id)
      await expect(host.resolveCronWorkspace(ws, 'cron-morning', a.id)).rejects.toThrow()
      await expect(host.resolveCronWorkspace(path.join(ws, 'catalog'), 'cron-other', b.id)).rejects.toThrow()
    } finally { fs.rmSync(ws, { recursive: true, force: true }) }
  })

  it('uses the admitted conversation for CronCreate even when another workspace shares its root', async () => {
    const ws = tmpWs()
    try {
      const { host, a, b } = await catalog(ws)
      await host.admit('chat', ws, a.id)
      await host.admit('other', ws, b.id)
      registerCronRunner(ws, async () => {}, undefined, async (sessionId, dir) =>
        cronScope(await host.snapshot(), dir, (await host.assertSession(sessionId)).id))
      const draft = { prompt: 'hello', schedule: '* * * * *', workspaceId: b.id }
      await cronCreateTool.execute(draft, { workspaceRoot: ws, sessionId: 'chat' })
      expect(readCrons(ws)[0].workspaceId).toBe(a.id)
      await expect(cronCreateTool.execute(draft, { workspaceRoot: ws, sessionId: 'unknown' })).rejects.toThrow()
      const sibling = { workspaceRoot: ws, sessionId: 'other' }
      const id = readCrons(ws)[0].id
      expect(await cronListTool.execute({}, sibling)).toBe('No scheduled tasks.')
      await expect(cronUpdateTool.execute({ id, paused: true }, sibling)).rejects.toThrow()
      await expect(cronDeleteTool.execute({ id }, sibling)).rejects.toThrow()
      expect(readCrons(ws)[0].paused).toBe(false)
      expect(readCrons(ws)).toHaveLength(1)
    } finally {
      stopCronRunner()
      fs.rmSync(ws, { recursive: true, force: true })
    }
  })

  it('re-reads ownership under the trigger lock if an earlier task yields while a legacy task is being assigned', async () => {
    const ws = tmpWs()
    try {
      const first = { id: 'first', prompt: 'p', schedule: '* * * * *', createdAt: new Date().toISOString(), workspaceId: 'a' }
      const next = { ...first, id: 'next', workspaceId: undefined }
      saveCrons(ws, [first, next, { ...first, id: 'third' }])
      const calls: Array<string | undefined> = []
      registerCronRunner(ws, async (_prompt, _schedule, entry, token) => {
        calls.push(entry.workspaceId)
        if (entry.id === first.id) saveCronTask(ws, next, 'b')
        if (entry.id === next.id) registerCronRunner(path.join(ws, 'other'), async () => { calls.push('wrong-root') })
        releaseCronFireLock(token)
      })
      await checkAndFire(ws)
      expect(calls).toEqual(['a', 'b'])
    } finally {
      stopCronRunner()
      fs.rmSync(ws, { recursive: true, force: true })
    }
  })

  it('uses an existing cron session or a unique directory, never guesses between siblings or falls back from an archive', async () => {
    const ws = tmpWs()
    try {
      const { host, a, b } = await catalog(ws)
      await host.admit('cron-known', ws, a.id)
      const state = await host.snapshot()
      const inA = cronScope(state, ws, a.id)
      const inB = cronScope(state, ws, b.id)
      expect(inA.membership('known')).toBe('own')
      expect(inB.membership('known')).toBe('other')
      expect(inB.membership('first', a.id)).toBe('other')
      expect(inB.membership('unknown')).toBe('unassigned')
      expect(() => cronScope(state, ws)).toThrow(/Choose a workspace/)
      expect(await host.resolveCronWorkspace(ws, 'cron-known')).toBe(a.id)
      await expect(host.resolveCronWorkspace(ws, 'cron-unknown')).rejects.toThrow(/Choose a workspace/)
      const old = { id: 'unknown', prompt: 'old', schedule: '* * * * *', createdAt: new Date().toISOString(), paused: true }
      saveCrons(ws, [old])
      saveCronTask(ws, { ...old, paused: false, prompt: 'stale' }, b.id, 'pause')
      expect(readCrons(ws)[0]).toEqual({ ...old, paused: false })
      expect(saveCronTask(ws, old, a.id).workspaceId).toBe(a.id)
      await host.action({ type: 'workspace.archive', workspaceId: b.id, archived: true })
      await expect(host.resolveCronWorkspace(ws, 'cron-unknown')).rejects.toThrow(/Choose a workspace/)
      await expect(host.resolveCronWorkspace(ws, 'cron-archived', b.id)).rejects.toThrow()
      const legacy = path.join(ws, 'legacy')
      fs.mkdirSync(legacy)
      const id = await host.resolveCronWorkspace(legacy, 'cron-first')
      expect(await host.resolveCronWorkspace(legacy, 'cron-second')).toBe(id)
    } finally { fs.rmSync(ws, { recursive: true, force: true }) }
  })
})

describe('CronCreate 新参数面（Batch 6）', () => {
  it('完整场景（ZCode 对齐）：outputDir/邮件/护栏/allow 带依据 → 全部落库', async () => {
    const ws = tmpWs()
    const res = await cronCreateTool.execute(
      {
        title: '每日 AI 新闻',
        prompt: '每天早上 9 点推送 AI 新闻，存放在 news 目录',
        schedule: '0 9 * * *',
        outputDir: 'news',
        mailNotify: true,
        mailAttachOutputs: true,
        maxTurns: 40,
        timeoutMs: 900_000,
        writeAccess: 'allow',
        allowBasis: '推送 AI 新闻，存放在 news 目录'
      },
      { workspaceRoot: ws } as any
    )
    const entry = readCrons(ws)[0]
    expect(entry.writeAccess).toBe('allow')
    expect(entry.outputDir).toBe('news')
    expect(entry.mailNotify).toBe(true)
    expect(entry.mailAttachOutputs).toBe(true)
    expect(entry.maxTurns).toBe(40)
    expect(entry.timeoutMs).toBe(900_000)
    expect(res).toContain('Write access: allow')
    expect(res).toContain('Next run:')
    // 结构化卡片尾部（渲染层 CronTaskCard 数据源）
    expect(res).toContain('NEXUS-CRON-CARD')
    expect(res).toContain(`"id":"${entry.id}"`)
    fs.rmSync(ws, { recursive: true, force: true })
  })

  it('提权闸：无依据 / 依据非原文 / 产出型说法 → 强制 readonly', async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ instruction: 'x' } as any, '每天检查更新'],
      [{ writeAccess: 'allow' } as any, '每天检查更新'],
      [{ writeAccess: 'allow', allowBasis: '生成一份摘要' } as any, '生成一份摘要'], // 产出型不足
      [{ writeAccess: 'allow', allowBasis: '修改代码' } as any, '每天检查更新'], // 依据不在原文
      [{ writeAccess: 'allow', allowBasis: '不要修改代码' } as any, '不要修改代码'] // 否定
    ]
    for (const [args, prompt] of cases) {
      const ws = tmpWs()
      await cronCreateTool.execute({ ...args, prompt, schedule: '0 9 * * *' } as any, { workspaceRoot: ws } as any)
      expect(readCrons(ws)[0].writeAccess).toBe('readonly')
      fs.rmSync(ws, { recursive: true, force: true })
    }
  })

  it('结果文本附 croner 实算下次运行 + 卡片尾部；缺省参数不落可选字段', async () => {
    const ws = tmpWs()
    const res = await cronCreateTool.execute({ prompt: '总结今日资讯', schedule: '0 9 * * *' }, { workspaceRoot: ws } as any)
    expect(res).toMatch(/Next run: .+/)
    expect(res).toContain('"schedule":"0 9 * * *"')
    const entry = readCrons(ws)[0]
    expect(entry.outputDir).toBeUndefined()
    expect(entry.mailNotify).toBeUndefined()
    expect(entry.maxTurns).toBeUndefined()
    expect(entry.writeAccess).toBe('readonly')
    fs.rmSync(ws, { recursive: true, force: true })
  })
})

describe('allowCronRoot/removeCronRoot — 产出目录沙箱白名单', () => {
  it('放行后 SandboxGuard 允许写该目录；移除后恢复拒绝', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-b6-out-'))
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-b6-ws-'))
    const guard = new SandboxGuard({ workspaceRoot: ws, allowTempDirs: false } as any)
    const target = path.join(outside, 'news.md')
    // 默认：工作区外拒绝
    expect(guard.validateFileTarget(target).passed).toBe(false)
    allowCronRoot(outside)
    expect(guard.validateFileTarget(target).passed).toBe(true)
    removeCronRoot(outside)
    expect(guard.validateFileTarget(target).passed).toBe(false)
    fs.rmSync(outside, { recursive: true, force: true })
    fs.rmSync(ws, { recursive: true, force: true })
  })
})
