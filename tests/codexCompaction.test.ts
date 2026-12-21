import { describe, expect, test } from 'bun:test'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  ContextCompactor,
  buildCompactedHistory,
  isSummaryMessage,
  estimateTokens,
  SUMMARIZATION_PROMPT,
  SUMMARY_PREFIX,
  SUMMARY_MERGE_MARKER,
  COMPACT_USER_MESSAGE_MAX_TOKENS,
  AUTO_COMPACT_PERCENT,
  DEFAULT_EFFECTIVE_CONTEXT_WINDOW_PERCENT,
  NO_SUMMARY_PLACEHOLDER,
} from '../src/main/agent/memory/ContextCompactor'
import type { LLMMessage, ILLMProvider } from '../src/main/agent/providers/LLMProvider'
import { query } from '../src/agent/core/query'
import { ToolRegistry } from '../src/main/agent/tools/ToolRegistry'
import { z } from 'zod'

/**
 * Codex 对齐测试（锚点值取自 codex-rs 源码单测与常量）：
 * - openai_models.rs:2052-2083 单测锚点：max=400_000 → usable=380_000, auto_limit=360_000；
 *   context_window=272_000 + override=250_000 + percent=95 → full=258_400, auto=244_800
 * - compact.rs:63 COMPACT_USER_MESSAGE_MAX_TOKENS = 20_000
 * - prompts/templates/compact/{prompt,summary_prefix}.md 逐字模板
 */

describe('Codex — 阈值语义（context_window.rs / openai_models.rs）', () => {
  test('auto limit = 90% 窗口、full limit = 95% 窗口（Codex 400k 锚点）', () => {
    const compactor = new ContextCompactor({ contextWindowTokens: 400_000 })
    const status = compactor.tokenStatus([])
    expect(status.autoCompactTokenLimit).toBe(360_000) // (400_000 * 9) / 10
    expect(status.fullContextWindowLimit).toBe(380_000) // 400_000 * 95%
    expect(status.tokenLimitReached).toBe(false)
    expect(status.postTurnThresholdReached).toBe(false) // post-turn 默认 0 = 关闭
    expect(AUTO_COMPACT_PERCENT).toBe(90)
    expect(DEFAULT_EFFECTIVE_CONTEXT_WINDOW_PERCENT).toBe(95)
  })

  test('用户覆盖被钳到 ≤90% 窗口（Codex min(limit, context_limit)；272k 锚点）', () => {
    // Codex 锚点：context_window=272_000, override=250_000, percent=95
    // → full = 272_000*95% = 258_400；auto = min(250_000, 272_000*90%) = 244_800
    const compactor = new ContextCompactor({
      contextWindowTokens: 272_000,
      autoCompactTokenLimit: 250_000,
    })
    const status = compactor.tokenStatus([])
    expect(status.fullContextWindowLimit).toBe(258_400)
    expect(status.autoCompactTokenLimit).toBe(244_800)
  })

  test('用户覆盖高于 90% 时被压回 90%（只允许更严）', () => {
    const compactor = new ContextCompactor({ contextWindowTokens: 100_000, autoCompactTokenLimit: 99_000 })
    expect(compactor.tokenStatus([]).autoCompactTokenLimit).toBe(90_000)
  })

  test('post-turn 阈值：默认 0=关闭；>0 时按百分比判定（turn_end_compaction_threshold_reached）', async () => {
    const filler = (n: number) => ({ role: 'user' as const, content: 'x'.repeat(Math.ceil(n * 3.5)) })
    const off = new ContextCompactor({ contextWindowTokens: 100_000 })
    expect(off.tokenStatus([filler(80_000)]).postTurnThresholdReached).toBe(false)

    const on = new ContextCompactor({ contextWindowTokens: 100_000, postTurnCompactThresholdPercent: 50 })
    // active=80k ≥ full(95k)×50% → 触发（AgentEngine completed 分支消费该标志）
    expect(on.tokenStatus([filler(80_000)]).postTurnThresholdReached).toBe(true)
    expect(on.tokenStatus([filler(20_000)]).postTurnThresholdReached).toBe(false)

    // 端到端（复审要求）：flag=true 且 tokenLimitReached=false 时，AgentEngine 的
    // post-turn 路径传 force:true，压缩真实发生而非空转
    const status = on.tokenStatus([filler(80_000)])
    expect(status.postTurnThresholdReached).toBe(true)
    expect(status.tokenLimitReached).toBe(false) // 80k < auto limit 90k：仅 post-turn 阈值触发
    const compacted = await on.compactHistory([filler(80_000)], { force: true })
    expect(compacted.compacted).toBe(true)
  })

  test('needsCompaction：active ≥ auto limit 或 ≥ full limit 触发', () => {
    const compactor = new ContextCompactor({ contextWindowTokens: 400_000 })
    // n tokens ≈ n*3.5 个 'x'（3.5 chars/token 近似）
    const filler = (n: number) => ({ role: 'user' as const, content: 'x'.repeat(Math.ceil(n * 3.5)) })
    expect(compactor.needsCompaction([])).toBe(false)
    expect(compactor.needsCompaction([filler(355_000)])).toBe(false)
    expect(compactor.needsCompaction([filler(365_000)])).toBe(true)
  })
})

describe('Codex — 摘要 prompt 逐字对齐（prompts/templates/compact）', () => {
  test('常量与 Codex 仓库基准快照字节级一致（外部基准 diff，非自证）', () => {
    const referenceDir = path.join(__dirname, '..', 'docs', 'codex-alignment', 'reference')
    const promptReference = fs.readFileSync(path.join(referenceDir, 'compact-prompt.md'), 'utf-8')
    const prefixReference = fs.readFileSync(path.join(referenceDir, 'summary-prefix.md'), 'utf-8')
    // 仓库 blob 均为 LF；Windows autocrlf 检出会把工作区快照 smudge 成 CRLF，而 bun
    // 转译把 TS 模板字面量归一为 LF——两侧统一 LF 后比对，消除环境差异（内容仍逐字节）
    const toLf = (s: string) => s.replace(/\r\n/g, '\n')
    expect(toLf(SUMMARIZATION_PROMPT)).toBe(toLf(promptReference))
    expect(toLf(SUMMARY_PREFIX)).toBe(toLf(prefixReference))
  })

  test('SUMMARIZATION_PROMPT 关键句逐字一致', () => {
    expect(SUMMARIZATION_PROMPT).toContain('You are performing a CONTEXT CHECKPOINT COMPACTION.')
    expect(SUMMARIZATION_PROMPT).toContain('handoff summary for another LLM that will resume the task')
    expect(SUMMARIZATION_PROMPT).toContain('Current progress and key decisions made')
    expect(SUMMARIZATION_PROMPT).toContain('Important context, constraints, or user preferences')
    expect(SUMMARIZATION_PROMPT).toContain('What remains to be done (clear next steps)')
    expect(SUMMARIZATION_PROMPT).toContain('Any critical data, examples, or references needed to continue')
  })

  test('SUMMARY_PREFIX 逐字一致；isSummaryMessage 以前缀识别（compact.rs:621-623）', () => {
    expect(SUMMARY_PREFIX).toContain('Another language model started to solve this problem')
    // 审查修正锚点：原文无 "you"（"...to assist with your own analysis:"）
    expect(SUMMARY_PREFIX).toContain('use the information in this summary to assist with your own analysis:')
    expect(SUMMARY_PREFIX).not.toContain('assist you with')
    expect(isSummaryMessage({ role: 'user', content: `${SUMMARY_PREFIX}\nabc` })).toBe(true)
    expect(isSummaryMessage({ role: 'user', content: 'regular user message' })).toBe(false)
  })

  test('LLM 摘要：全量历史 + prompt 作为末条 user 输入；响应文本成为摘要', async () => {
    const received: LLMMessage[][] = []
    const provider: ILLMProvider = {
      async chatStream(messages) {
        received.push(messages)
        return { fullThinking: '', fullContent: 'HANDOFF: finished auth module, next: tests', toolCalls: [] }
      },
    }
    const compactor = new ContextCompactor({ llmProvider: provider, thresholdTokens: 10 })
    const history: LLMMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'do auth' },
      { role: 'assistant', content: 'done' },
    ]
    const res = await compactor.compactHistory(history)
    expect(res.compacted).toBe(true)
    // 请求 = 克隆全量历史 + SUMMARIZATION_PROMPT 作为 user 输入（compact.rs:276-281）
    expect(received[0].length).toBe(4)
    expect(received[0][3].role).toBe('user')
    expect(received[0][3].content).toBe(SUMMARIZATION_PROMPT)
    // 摘要进入新历史（传输层与保留 user 合并）
    const merged = res.messages.find((m) => m.role === 'user')!
    expect(merged.content).toContain('HANDOFF: finished auth module, next: tests')
    expect(merged.content).toContain('Another language model started to solve this problem')
  })

  test('LLM 空输出 → 压缩失败上抛（对齐 "completed without an assistant summary"）', async () => {
    const provider: ILLMProvider = {
      async chatStream() {
        return { fullThinking: '', fullContent: '', toolCalls: [] }
      },
    }
    const compactor = new ContextCompactor({ llmProvider: provider, thresholdTokens: 10 })
    await expect(
      compactor.compactHistory([{ role: 'user', content: 'hello world task' }], { force: true })
    ).rejects.toThrow('assistant summary')
  })

  test('compactPrompt 覆盖内置模板（对齐 config.compact_prompt）', async () => {
    const received: string[] = []
    const provider: ILLMProvider = {
      async chatStream(messages) {
        received.push(messages[messages.length - 1].content ?? '')
        return { fullThinking: '', fullContent: 'sum', toolCalls: [] }
      },
    }
    const compactor = new ContextCompactor({ llmProvider: provider, thresholdTokens: 10, compactPrompt: 'CUSTOM PROMPT' })
    await compactor.compactHistory([{ role: 'user', content: 'task' }], { force: true })
    expect(received[0]).toBe('CUSTOM PROMPT')
  })
})

describe('Codex — 历史重建（build_compacted_history）', () => {
  test('只保留真实用户消息；旧摘要被过滤（is_summary_message）', () => {
    const nonSystem: LLMMessage[] = [
      { role: 'user', content: 'first task' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: `${SUMMARY_PREFIX}\nOLD SUMMARY` },
      { role: 'assistant', content: 'a2', tool_calls: [{ id: 'c1', type: 'function', function: { name: 't', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', name: 't', content: 'out' },
      { role: 'user', content: 'second task' },
    ]
    const built = buildCompactedHistory({ role: 'system', content: 'sys' }, nonSystem, 'S')
    const users = built.filter((m) => m.role === 'user')
    expect(users.map((m) => m.content)).toEqual(['first task', 'second task', `${SUMMARY_PREFIX}\nS`])
    expect(built.some((m) => m.role === 'assistant' || m.role === 'tool')).toBe(false)
  })

  test('20k token 预算：从最新到最旧装填，超预算截断', () => {
    expect(COMPACT_USER_MESSAGE_MAX_TOKENS).toBe(20_000)
    const big = 'y'.repeat(3.5 * 15_000) // ≈15k tokens each
    const nonSystem: LLMMessage[] = [
      { role: 'user', content: big },        // 旧
      { role: 'user', content: 'middle' },
      { role: 'user', content: big },        // 新
    ]
    const built = buildCompactedHistory(undefined, nonSystem, 'S')
    const users = built.filter((m) => m.role === 'user')
    // 最新 big（≈15k）+ middle（1）先装填；第三条 big 超剩余预算 → 截断装填后停止
    const retainedTokens = users.slice(0, -1).reduce((sum, m) => sum + estimateTokens(m.content ?? ''), 0)
    expect(retainedTokens).toBeLessThanOrEqual(COMPACT_USER_MESSAGE_MAX_TOKENS + 100)
    expect(users[users.length - 1].content).toBe(`${SUMMARY_PREFIX}\nS`)
    // 顺序：截断的旧消息在前（时间序），摘要在末尾
    expect(users[0].content!.length).toBeLessThan(big.length)
  })

  test('空摘要回退 "(no summary available)"（compact.rs:807-811 原文）', () => {
    const built = buildCompactedHistory(undefined, [{ role: 'user', content: 'q' }], '   ')
    expect(built[built.length - 1].content).toBe(`${SUMMARY_PREFIX}\n${NO_SUMMARY_PLACEHOLDER}`)
  })

  test('回归守护：传输层合并残留的旧摘要后缀被剥除（stripTrailingSummary）', () => {
    // sanitize Phase 3 会把 [user, summary] 合并成单条 user（\n\n 拼接），
    // 合并消息不以 SUMMARY_PREFIX 开头——前缀判定失效，必须按合并标记剥除
    const merged: LLMMessage[] = [
      { role: 'user', content: `first task\n\nsecond task${SUMMARY_MERGE_MARKER}OLD SUMMARY` },
    ]
    const built = buildCompactedHistory(undefined, merged, 'NEW')
    const users = built.filter((m) => m.role === 'user')
    expect(users.map((m) => m.content)).toEqual(['first task\n\nsecond task', `${SUMMARY_PREFIX}\nNEW`])
    // 剥除后仍有真实内容则保留该内容
    const partial = buildCompactedHistory(
      undefined,
      [{ role: 'user', content: `pad${SUMMARY_MERGE_MARKER}OLD` }],
      'NEW'
    )
    expect(partial.filter((m) => m.role === 'user').map((m) => m.content)).toEqual([
      'pad',
      `${SUMMARY_PREFIX}\nNEW`,
    ])
    // 剥除后仅空白的纯摘要残留整条丢弃
    const residue = buildCompactedHistory(
      undefined,
      [{ role: 'user', content: `   ${SUMMARY_MERGE_MARKER}OLD` }],
      'NEW'
    )
    expect(residue.filter((m) => m.role === 'user').map((m) => m.content)).toEqual([`${SUMMARY_PREFIX}\nNEW`])
  })

  test('回归守护：连续两次压缩，第一轮摘要不混入第二轮保留的用户消息', async () => {
    let call = 0
    const provider: ILLMProvider = {
      async chatStream() {
        call++
        return { fullThinking: '', fullContent: `SUMMARY-V${call}`, toolCalls: [] }
      },
    }
    const compactor = new ContextCompactor({ llmProvider: provider, thresholdTokens: 10 })
    const history: LLMMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'do auth' },
      { role: 'assistant', content: 'done' },
      { role: 'user', content: 'do tests' },
      { role: 'assistant', content: 'done2' },
    ]
    const r1 = await compactor.compactHistory(history, { force: true })
    const r2 = await compactor.compactHistory(r1.messages, { force: true })
    // 第二轮保留的 user 消息只含真实用户输入；SUMMARY-V1 已被剥除
    const retainedUsers = r2.messages.filter((m) => m.role === 'user')
    for (const m of retainedUsers) {
      expect(m.content).not.toContain('SUMMARY-V1')
    }
    // 新摘要在场（合并进末条 user）
    expect(retainedUsers.some((m) => m.content?.includes('SUMMARY-V2'))).toBe(true)
    // 真实用户消息仍在
    expect(retainedUsers.some((m) => m.content?.includes('do auth'))).toBe(true)
    expect(retainedUsers.some((m) => m.content?.includes('do tests'))).toBe(true)
  })
})

describe('Codex — mid-turn 自动压缩（query 循环触发）', () => {
  test('采样步完成后触发压缩，下一步采样收到压缩后的历史', async () => {
    const registry = new ToolRegistry()
    registry.registerTool({
      name: 'echo_big',
      description: 'returns a big result',
      parameters: z.object({}),
      isReadOnly: () => true,
      execute: async () => 'BIG '.repeat(4000), // ≈4.5k tokens，两轮即可越过小阈值
    })

    const providerCalls: LLMMessage[][] = []
    let step = 0
    const provider: ILLMProvider = {
      async chatStream(messages) {
        providerCalls.push(messages)
        step += 1
        if (step === 1) {
          return { fullThinking: '', fullContent: '', toolCalls: [{ id: 'c1', name: 'echo_big', arguments: {} }] }
        }
        return { fullThinking: '', fullContent: 'final answer', toolCalls: [] }
      },
    }

    const compactor = new ContextCompactor({ thresholdTokens: 3_000, contextWindowTokens: 10_000 })
    const events: any[] = []
    const stream = query({
      messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'run the tool' }],
      toolRegistry: registry,
      provider,
      workspaceRoot: '.',
      autoCompact: { compactor },
    })
    const terminal = await (async () => {
      while (true) {
        const next = await stream.next()
        if (next.done) return next.value
        events.push(next.value)
      }
    })()

    expect(terminal.reason).toBe('completed')
    // 触发了 mid-turn 压缩事件
    expect(events.some((e) => e.type === 'compacted')).toBe(true)
    // 第二次采样收到的是压缩后的历史（含 Codex 摘要前缀，且远小于未压缩体量）
    const secondCall = providerCalls[1]
    const secondContent = secondCall.map((m) => m.content ?? '').join('\n')
    expect(secondContent).toContain('Another language model started to solve this problem')
  }, 20000)
})

describe('Codex — post-turn 端到端（AgentEngine completed 后真实压缩）', () => {
  test('阈值独立触发（tokenLimitReached=false）时 completed 后历史被压缩而非空转', async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-codex-postturn-'))
    const { AgentEngine } = await import('../src/main/agent/core/AgentEngine')
    const { MockLLMProvider } = await import('../src/main/agent/providers/LLMProvider')
    const events: any[] = []
    const engine = new AgentEngine({
      workspaceRoot: workspace,
      customProvider: new MockLLMProvider(),
      contextWindowTokens: 100_000,
      postTurnCompactThresholdPercent: 50,
    })
    engine.on('event', (evt: any) => events.push(evt))
    const filler = (n: number) => ({ role: 'user' as const, content: 'x'.repeat(Math.ceil(n * 3.5)) })

    const initial = [filler(80_000), { role: 'assistant' as const, content: 'ok' }]
    await engine.run('next step', { initialMessages: initial })

    // 80k < auto limit 90k（tokenLimitReached=false）但 ≥ full(95k)×50% → completed 后必须真压缩
    expect(events.some((e) => e.type === 'compacted')).toBe(true)
    const history = engine.getConversationHistory()
    expect(history.some((m) => m.content?.includes('Another language model started to solve this problem'))).toBe(true)
  }, 20000)
})
