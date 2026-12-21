import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { createDefaultAgentEngine } from '../src/main/agent'
import { resetSessionTodosForTest } from '../src/main/agent/tools/coreTools'
import type { ILLMProvider, LLMMessage, LLMStreamChunk } from '../src/main/agent/providers/LLMProvider'
import type { AgentTool } from '../src/main/agent/tools/ToolRegistry'

/**
 * Task list 简单提醒（判断依据 = 对话记录，非计数器）：
 * 最近记录（conversationHistory，即写入 transcript 的同一份）里 assistant 累计 ≥3 次工具调用
 * 且全程未用 TodoWrite → 在模型请求边界注入一条 user 提醒。
 * 关闭：记录里用过 TodoWrite（本会话不再提醒）/ 本回合已提醒过（不重复）/ 环境开关。
 */
class ScriptedProvider implements ILLMProvider {
  seen: LLMMessage[][] = []
  private n = 0
  /** 按序返回的回合脚本：每项 = 该次请求让模型发起的工具调用（undefined = 纯文本收尾） */
  constructor(private script: Array<Array<{ id: string; name: string; arguments: Record<string, unknown> }> | undefined>) {}
  async chatStream(messages: LLMMessage[], _tools: AgentTool[], onChunk: (c: LLMStreamChunk) => void) {
    this.seen.push(messages.map((m) => ({ ...m })))
    this.n += 1
    const calls = this.script[this.n - 1]
    if (calls && calls.length) {
      for (const tc of calls) onChunk({ toolCalls: [tc] })
      return { fullThinking: '', fullContent: '', toolCalls: calls }
    }
    onChunk({ content: 'done' })
    return { fullThinking: '', fullContent: 'done', toolCalls: [] }
  }
}

const NUDGE_MARK = "task list tools haven't been used"
const readCall = (i: number) => ({ id: `r${i}`, name: 'TodoRead', arguments: {} })
const todoCall = (i: number) => ({
  id: `w${i}`, name: 'TodoWrite',
  arguments: { todos: [{ content: 'A', status: 'in_progress', activeForm: 'Doing A' }] },
})

async function withEngine<T>(
  script: Array<Array<{ id: string; name: string; arguments: Record<string, unknown> }> | undefined>,
  body: (provider: ScriptedProvider, engine: ReturnType<typeof createDefaultAgentEngine>) => Promise<T>,
  env?: Record<string, string>
): Promise<T> {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-nudge2-'))
  const prev: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(env ?? {})) { prev[k] = process.env[k]; process.env[k] = v }
  try {
    const provider = new ScriptedProvider(script)
    const engine = createDefaultAgentEngine({
      workspaceRoot: workspace, customProvider: provider,
      sessionId: 'nudge-sess', memoryExtraction: 'regex',
    })
    return await body(provider, engine)
  } finally {
    for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
    await fs.rm(workspace, { recursive: true, force: true })
    resetSessionTodosForTest()
  }
}

describe('Task list 简单提醒（依据对话记录）', () => {
  beforeEach(() => resetSessionTodosForTest())
  afterEach(() => resetSessionTodosForTest())

  it('记录里 ≥3 次工具调用且未用 TodoWrite → 注入提醒', async () => {
    await withEngine(
      [[readCall(1)], [readCall(2)], [readCall(3)], [readCall(4)], undefined],
      async (provider, engine) => {
        await engine.run('干活', { sessionId: 'nudge-sess' })
        expect(provider.seen.some((msgs) => msgs.some((m) => typeof m.content === 'string' && m.content.includes(NUDGE_MARK)))).toBe(true)
      }
    )
  })

  it('关闭条件①：记录里用过 TodoWrite → 不再提醒', async () => {
    await withEngine(
      [[readCall(1)], [readCall(2)], [todoCall(3)], [readCall(4)], [readCall(5)], [readCall(6)], undefined],
      async (provider, engine) => {
        await engine.run('干活', { sessionId: 'nudge-sess' })
        expect(provider.seen.some((msgs) => msgs.some((m) => typeof m.content === 'string' && m.content.includes(NUDGE_MARK)))).toBe(false)
      }
    )
  })

  it('关闭条件②：本回合已提醒过 → 不重复注入（最终历史里只有一条提醒）', async () => {
    await withEngine(
      [[readCall(1)], [readCall(2)], [readCall(3)], [readCall(4)], [readCall(5)], [readCall(6)], undefined],
      async (provider, engine) => {
        await engine.run('干活', { sessionId: 'nudge-sess' })
        // 提醒注入后留在历史里是正常语义(cc 同款);断言最终请求的历史里只有【一条】提醒
        const lastRequest = provider.seen[provider.seen.length - 1]
        const count = lastRequest.filter((m) => typeof m.content === 'string' && m.content.includes(NUDGE_MARK)).length
        expect(count).toBe(1)
      }
    )
  })

  it('工具调用不足 3 次 → 不提醒（短任务无清单属正常）', async () => {
    await withEngine(
      [[readCall(1)], [readCall(2)], undefined],
      async (provider, engine) => {
        await engine.run('小活', { sessionId: 'nudge-sess' })
        expect(provider.seen.some((msgs) => msgs.some((m) => typeof m.content === 'string' && m.content.includes(NUDGE_MARK)))).toBe(false)
      }
    )
  })

  it('跨用户回合累计:每回合 2 步(单回合不达阈值)累计到 3 步即提醒(官方 several turns 语义)', async () => {
    await withEngine(
      [[readCall(1)], [readCall(2)], undefined, [readCall(3)], [readCall(4)], undefined],
      async (provider, engine) => {
        await engine.run('第一段', { sessionId: 'nudge-sess' })
        // 回合1 只有 2 步 → 不提醒
        expect(provider.seen.some((m) => m.some((x) => typeof x.content === 'string' && x.content.includes(NUDGE_MARK)))).toBe(false)
        await engine.run('第二段', { sessionId: 'nudge-sess' })
        // 回合2 再 2 步,跨回合累计 4 步 → 提醒
        expect(provider.seen.some((m) => m.some((x) => typeof x.content === 'string' && x.content.includes(NUDGE_MARK)))).toBe(true)
      }
    )
  })

  it('复位回归:提醒过的回合 abort/error 结束后,下一回合仍能提醒(第二轮审查 P1)', async () => {
    await withEngine(
      [
        [readCall(1)], [readCall(2)], [readCall(3)], [readCall(4)], [readCall(5)], [readCall(6)],
        undefined, undefined, undefined, undefined, undefined, undefined,
      ],
      async (provider, engine) => {
        // 回合1:跑够 3 步触发提醒,然后 abort(非 completed → 旧实现复位不了)
        const first = engine.run('第一回合', { sessionId: 'nudge-sess' })
        await new Promise((r) => setTimeout(r, 50))
        engine.abort()
        await first.catch(() => undefined)
        const afterTurn1 = provider.seen.filter((m) => m.some((x) => typeof x.content === 'string' && x.content.includes(NUDGE_MARK))).length
        expect(afterTurn1).toBeGreaterThan(0)

        // 回合2:再跑 3 步,若 sentThisTurn 未复位则永远静默
        await engine.run('第二回合', { sessionId: 'nudge-sess' })
        const total = provider.seen.filter((m) => m.some((x) => typeof x.content === 'string' && x.content.includes(NUDGE_MARK))).length
        expect(total).toBeGreaterThan(afterTurn1)
      }
    )
  })

  it('关闭条件③：NEXUS_DISABLE_TODO_NUDGE=1 → 完全关闭', async () => {
    await withEngine(
      [[readCall(1)], [readCall(2)], [readCall(3)], [readCall(4)], undefined],
      async (provider, engine) => {
        await engine.run('干活', { sessionId: 'nudge-sess' })
        expect(provider.seen.some((msgs) => msgs.some((m) => typeof m.content === 'string' && m.content.includes(NUDGE_MARK)))).toBe(false)
      },
      { NEXUS_DISABLE_TODO_NUDGE: '1' }
    )
  })
})
