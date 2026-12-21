import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import * as os from 'node:os'
import { MemoryHousekeeping, type MemoryForkRequest, type RestrictedForkRunner } from '../src/main/agent/memory/MemoryHousekeeping'
import { MemoryManager } from '../src/main/agent/memory/MemoryManager'
import type { LLMMessage } from '../src/main/agent/providers/LLMProvider'
import { acquireConsolidationOwner } from '../src/main/agent/memory/consolidationOwner'
import { MEMORY_SUMMARY_FILENAME } from '../src/main/agent/memory/paths'
import { validateMemoryWorkspace } from '../src/main/agent/memory/memoryBaseline'

function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r }); return { promise, resolve } }
// dream 启动链含 git 基线准备(Windows 上 ~300ms 且随系统负载波动):1ms×100 的预算过于紧张曾致
// 偶发超时(同 agent_memory_e2e 负载型偶发);放宽到 25ms×200=5s,条件满足即刻返回
async function waitFor(check: () => boolean) { for (let i = 0; i < 200; i++) { if (check()) return; await new Promise(r => setTimeout(r, 25)) } throw new Error('Condition timed out') }
const turn = (content: string): LLMMessage[] => [{ role: 'user', content }]
describe('memory housekeeping lifecycle and source defaults', () => {
  let root: string, manager: MemoryManager
  const active: MemoryHousekeeping[] = []
  beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-memory-hooks-')); manager = new MemoryManager({ workspaceRoot: root, customMemoryDir: path.join(root, 'memory') }); await manager.ensureMemoryDir() })
  afterEach(async () => { for (const item of active.splice(0)) await item.dispose(); await fs.rm(root, { recursive: true, force: true }) })
  const create = (options: Partial<ConstructorParameters<typeof MemoryHousekeeping>[0]> = {}) => {
    const item = new MemoryHousekeeping({ sessionId: 'current', workspaceRoot: root, memoryManager: manager, ...options }); active.push(item); return item
  }
  it('background extraction and dream stay off without explicit policy', async () => {
    let count = 0
    await create({ runner: async () => { count++; return { completed: true } }, listOtherSessionsTouchedSince: async () => ['a', 'b', 'c', 'd', 'e'] }).afterTurn(turn('remember'))
    expect(count).toBe(0)
  })
  it('coalesces concurrent calls to latest snapshot, caps extract at 5 and skips direct writes', async () => {
    const gate = deferred<{ completed: boolean }>(), calls: MemoryForkRequest[] = []
    const runner: RestrictedForkRunner = async request => { calls.push(request); return calls.length === 1 ? gate.promise : { completed: true } }
    const item = create({ policy: { extractMemoriesEnabled: true }, runner })
    const first = item.afterTurn(turn('one'))
    await waitFor(() => calls.length === 1)
    const second = item.afterTurn([...turn('one'), ...turn('two')])
    const third = item.afterTurn([...turn('one'), ...turn('two'), ...turn('three')])
    gate.resolve({ completed: true }); await Promise.all([first, second, third])
    expect(calls.length).toBe(2); expect(calls[1].messages.at(-1)?.content).toBe('three')
    expect(calls[1].prompt).toContain('most recent ~2 messages'); expect(calls.every(r => r.maxTurns === 5)).toBe(true)
    const direct = [...calls[1].messages, ...turn('saved by main')]
    await item.afterTurn(direct, { mainMemoryWrites: true }); expect(calls.length).toBe(2)
    await item.afterTurn([...direct, ...turn('new fact')]); expect(calls[2].prompt).toContain('most recent ~1 messages')
  })
  it('does not advance extraction cursor on failed fork and does not share session cursor', async () => {
    const calls: MemoryForkRequest[] = []
    const runner: RestrictedForkRunner = async request => { calls.push(request); return { completed: calls.length !== 1 } }
    const one = create({ runner, policy: { extractMemoriesEnabled: true } })
    await one.afterTurn(turn('fact')); await one.afterTurn([...turn('fact'), ...turn('another')])
    expect(calls[1].prompt).toContain('most recent ~2 messages')
    const two = create({ sessionId: 'second', runner, policy: { extractMemoriesEnabled: true } })
    await two.afterTurn(turn('fact')); expect(calls[2].prompt).toContain('most recent ~1 messages')
  })
  it('identical closing assistant replies do not hide a later new user fact', async () => {
    const calls: MemoryForkRequest[] = []
    const item = create({ policy: { extractMemoriesEnabled: true }, runner: async request => { calls.push(request); return { completed: true } } })
    const first: LLMMessage[] = [{ role: 'user', content: 'fact one' }, { role: 'assistant', content: 'Okay' }]
    await item.afterTurn(first)
    await item.afterTurn([...first, { role: 'user', content: 'fact two' }, { role: 'assistant', content: 'Okay' }])
    expect(calls.length).toBe(2); expect(calls[1].prompt).toContain('most recent ~2 messages')
  })
  it('runs extraction before dream, excludes current session and rolls failed dream watermark back', async () => {
    const calls: MemoryForkRequest[] = []
    let now = Date.now()
    const item = create({ policy: { extractMemoriesEnabled: true, autoDreamEnabled: true }, now: () => now,
      listOtherSessionsTouchedSince: async () => ['current', 'a', 'b', 'c', 'd', 'e'],
      runner: async request => { calls.push(request); return { completed: request.kind === 'extract' } } })
    await item.afterTurn(turn('first'))
    expect(calls.map(c => c.kind)).toEqual(['extract', 'dream']); expect(calls[1].maxTurns).toBe(25)
    expect(calls[1].prompt).toContain('Sessions since last consolidation (5)')
    expect(await fs.stat(path.join(manager.getMemoryDir(), '.consolidate-lock')).catch(() => null)).toBeNull()
    await item.afterTurn([...turn('first'), ...turn('next')]); expect(calls.filter(c => c.kind === 'dream').length).toBe(1)
    now += 10 * 60 * 1000
    await item.afterTurn([...turn('first'), ...turn('third')]); expect(calls.filter(c => c.kind === 'dream').length).toBe(2)
  })
  it('gates consolidation at 5 other sessions and one in-flight dream per project', async () => {
    const gate = deferred<{ completed: boolean }>(); let count = 0
    const shared = { policy: { autoDreamEnabled: true }, listOtherSessionsTouchedSince: async () => ['a', 'b', 'c', 'd', 'e'], runner: async () => { count++; return gate.promise } }
    const one = create(shared), two = create({ ...shared, sessionId: 'two' })
    const run = one.afterTurn(turn('hello'))
    await waitFor(() => count === 1)
    await two.afterTurn(turn('other')); expect(count).toBe(1)
    gate.resolve({ completed: true }); await run
    await one.afterTurn(turn('later')); expect(count).toBe(1)
  })
  it('dispose aborts active work and suppresses pending trailing extraction', async () => {
    let count = 0
    const item = create({ policy: { extractMemoriesEnabled: true }, runner: async request => {
      count++; await new Promise<void>(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true })); return { completed: false }
    } })
    const run = item.afterTurn(turn('one')); await waitFor(() => count === 1)
    const trailing = item.afterTurn([...turn('one'), ...turn('two')])
    await item.dispose(); await Promise.all([run, trailing]); expect(count).toBe(1)
  })
  it('filesystem owner excludes another Host claim and releases after completion', async () => {
    const owner = await acquireConsolidationOwner(manager.getMemoryDir())
    expect(owner).not.toBeNull()
    expect(await acquireConsolidationOwner(manager.getMemoryDir())).toBeNull()
    owner!()
    const next = await acquireConsolidationOwner(manager.getMemoryDir())
    expect(next).not.toBeNull(); next!()
  })
})

describe('memory housekeeping CM-1 (Codex phase2 baseline/validation + guards)', () => {
  let root: string, manager: MemoryManager
  const active: MemoryHousekeeping[] = []
  beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-memory-cm1-')); manager = new MemoryManager({ workspaceRoot: root, customMemoryDir: path.join(root, 'memory') }); await manager.ensureMemoryDir() })
  afterEach(async () => { for (const item of active.splice(0)) await item.dispose(); await fs.rm(root, { recursive: true, force: true }) })
  const create = (options: Partial<ConstructorParameters<typeof MemoryHousekeeping>[0]> = {}) => {
    const item = new MemoryHousekeeping({ sessionId: 'current', workspaceRoot: root, memoryManager: manager, ...options }); active.push(item); return item
  }
  const dreamRunner = (impl: (request: MemoryForkRequest) => Promise<{ completed: boolean; writtenPaths?: string[] }>): { runner: RestrictedForkRunner; calls: MemoryForkRequest[] } => {
    const calls: MemoryForkRequest[] = []
    return { calls, runner: async request => {
      if (request.kind !== 'dream') { calls.push(request); return { completed: true } }
      calls.push(request); return impl(request)
    } }
  }
  const dreamPolicy = { extractMemoriesEnabled: true, autoDreamEnabled: true } as const
  const fiveSessions = async () => ['a', 'b', 'c', 'd', 'e']

  it('dream validation rolls back an oversized memory_summary.md and reports failure', async () => {
    const errors: string[] = []
    const { runner } = dreamRunner(async request => {
      // 模拟整合代理写出超限 summary（绕过 writeMemorySummary 的写入期上限）
      await fs.writeFile(path.join(request.memoryDir, MEMORY_SUMMARY_FILENAME), 'x'.repeat(11_000), 'utf8')
      return { completed: true, writtenPaths: [MEMORY_SUMMARY_FILENAME] }
    })
    await create({ policy: dreamPolicy, listOtherSessionsTouchedSince: fiveSessions, runner,
      onSaved: () => { throw new Error('onSaved must not fire for a failed dream') },
      onError: (err) => { errors.push(String((err as Error).message)) } })
      .afterTurn(turn('dream gone wrong'))
    expect(errors.some(message => message.includes('validation failed'))).toBe(true)
    // 回滚后超限 summary 消失
    expect(await fs.stat(path.join(manager.getMemoryDir(), MEMORY_SUMMARY_FILENAME)).catch(() => null)).toBeNull()
    // 锁水位回退（失败 dream 不推进 24h 水印）
    expect(await fs.stat(path.join(manager.getMemoryDir(), '.consolidate-lock')).catch(() => null)).toBeNull()
  })

  it('successful dream keeps the summary and commits a clean baseline', async () => {
    const { runner } = dreamRunner(async request => {
      await fs.writeFile(path.join(request.memoryDir, MEMORY_SUMMARY_FILENAME), '# Memory Summary\n\n- prefers bun test\n', 'utf8')
      return { completed: true, writtenPaths: [MEMORY_SUMMARY_FILENAME] }
    })
    const saved: Array<[string[], string]> = []
    await create({ policy: dreamPolicy, listOtherSessionsTouchedSince: fiveSessions, runner, onSaved: (paths, kind) => { saved.push([paths, kind]) } })
      .afterTurn(turn('dream ok'))
    expect(saved).toEqual([[[MEMORY_SUMMARY_FILENAME], 'dream']])
    expect((await fs.readFile(path.join(manager.getMemoryDir(), MEMORY_SUMMARY_FILENAME), 'utf8'))).toContain('prefers bun test')
    // 基线推进后工作区应为 clean（validate 通过且已 commit）
    const validation = await validateMemoryWorkspace(manager.getMemoryDir())
    expect(validation.ok).toBe(true)
  })

  it('passes unused memories as prune candidates (max_unused_days)', async () => {
    const oldFile = path.join(manager.getMemoryDir(), 'user_stale.md')
    await fs.writeFile(oldFile, 'stale', 'utf8')
    const fortyDaysAgo = (Date.now() - 40 * 24 * 60 * 60 * 1000) / 1000
    await fs.utimes(oldFile, fortyDaysAgo, fortyDaysAgo)
    const { runner, calls } = dreamRunner(async () => ({ completed: true }))
    await create({ policy: dreamPolicy, listOtherSessionsTouchedSince: fiveSessions, runner, dreamMaxUnusedDays: 30 })
      .afterTurn(turn('prune check'))
    expect(calls.some(request => request.kind === 'dream' && request.prompt.includes('Prune candidates') && request.prompt.includes('user_stale.md'))).toBe(true)
  })

  it('rootSession=false never runs maintenance (is_non_root_agent guard)', async () => {
    let count = 0
    await create({ policy: dreamPolicy, rootSession: false, listOtherSessionsTouchedSince: fiveSessions,
      runner: async () => { count++; return { completed: true } } })
      .afterTurn(turn('subagent turn'))
    expect(count).toBe(0)
  })

  it('disableOnExternalContext skips maintenance while external context is present', async () => {
    let count = 0
    const base = { policy: dreamPolicy, listOtherSessionsTouchedSince: fiveSessions, runner: (async () => { count++; return { completed: true } }) as RestrictedForkRunner }
    await create({ ...base, policy: { ...dreamPolicy, disableOnExternalContext: true }, hasExternalContext: () => true }).afterTurn(turn('polluted'))
    expect(count).toBe(0)
    await create({ ...base, policy: { ...dreamPolicy, disableOnExternalContext: true }, hasExternalContext: () => false }).afterTurn(turn('clean'))
    expect(count).toBeGreaterThan(0)
  })
})
