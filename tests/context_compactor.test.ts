import { describe, it, expect } from 'bun:test'
import {
  ContextCompactor,
  estimateTokens,
  estimateConversationTokens
} from '../src/main/agent/memory/ContextCompactor'
import type { LLMMessage } from '../src/main/agent/providers/LLMProvider'

describe('ContextCompactor Token Estimation', () => {
  it('should estimate token counts proportionally for text, code, and symbols', () => {
    const text = 'Hello world, this is a test prompt for token estimation.'
    const tokens = estimateTokens(text)
    expect(tokens).toBeGreaterThan(5)
    expect(tokens).toBeLessThan(30)

    // Chinese text has higher token density
    const cnText = '这是一段中文文本，用于测试中文字符的token估算准确性。'
    const cnTokens = estimateTokens(cnText)
    expect(cnTokens).toBeGreaterThan(10)
  })

  it('should calculate conversation total tokens across all roles and tool calls', () => {
    const history: LLMMessage[] = [
      { role: 'system', content: 'You are an agent.' },
      { role: 'user', content: 'Read file foo.ts' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'view_file', arguments: '{"path":"foo.ts"}' }
          }
        ]
      },
      {
        role: 'tool',
        name: 'view_file',
        tool_call_id: 'call_1',
        content: 'export const x = 42;'
      }
    ]

    const total = estimateConversationTokens(history)
    expect(total).toBeGreaterThan(20)
  })
})

describe('ContextCompactor History Compaction', () => {
  const compactor = new ContextCompactor({
    thresholdTokens: 200, // Small threshold for test
    preserveRecentRounds: 1
  })

  it('should not compact if tokens are below threshold', async () => {
    const history: LLMMessage[] = [
      { role: 'system', content: 'You are an agent.' },
      { role: 'user', content: 'Short prompt' },
      { role: 'assistant', content: 'Short answer' }
    ]

    const result = await compactor.compactHistory(history)
    expect(result.compacted).toBe(false)
    expect(result.messages.length).toBe(history.length)
  })

  it('should compact into Codex-style history: system + retained user messages + summary-as-user at end', async () => {
    // Generate long conversation
    const history: LLMMessage[] = [
      { role: 'system', content: 'You are an agent.' },
      { role: 'user', content: 'Round 1: ' + 'A'.repeat(300) },
      { role: 'assistant', content: 'Answer 1: ' + 'B'.repeat(300) },
      { role: 'user', content: 'Round 2: ' + 'C'.repeat(300) },
      { role: 'assistant', content: 'Answer 2: ' + 'D'.repeat(300) },
      { role: 'user', content: 'Recent prompt: ' + 'E'.repeat(50) },
      { role: 'assistant', content: 'Recent answer: ' + 'F'.repeat(50) }
    ]

    const result = await compactor.compactHistory(history)
    expect(result.compacted).toBe(true)

    // Codex build_compacted_history 结构：system 前缀 + 保留的真实用户消息（原样）+ 摘要（user 角色）；
    // 传输层 sanitize 会把连续 user 项合并为单条（Anthropic 交替约束），内容逐字保留
    const compacted = result.messages
    expect(compacted[0].role).toBe('system')
    const mergedUser = compacted.find((m) => m.role === 'user')!
    expect(mergedUser).toBeDefined()
    expect(mergedUser.content).toContain('Another language model started to solve this problem')
    expect(mergedUser.content).toContain('summary produced by the other language model')
    // 用户消息在 20k 预算内原样保留（含最近的 Recent prompt），摘要位于末尾
    expect(mergedUser.content).toContain('Recent prompt')
    expect(mergedUser.content).toContain('Round 1')
    expect(mergedUser.content!.indexOf('Recent prompt')).toBeLessThan(
      mergedUser.content!.indexOf('Another language model started')
    )
    // 不再保留 assistant/工具消息（对齐 collect_annotated_user_messages：只收真实用户消息）
    expect(compacted.some((m) => m.role === 'assistant' || m.role === 'tool')).toBe(false)
    // 旧 cc 风格 boundary 已随 Codex 对齐移除
    expect(compacted.some((m) => m.content?.includes('[compact_boundary]'))).toBe(false)
  })

  it('should maintain tool_use and tool_result pairing integrity during compaction', async () => {
    const history: LLMMessage[] = [
      { role: 'system', content: 'System prompt' },
      { role: 'user', content: 'Long request 1 ' + 'X'.repeat(400) },
      {
        role: 'assistant',
        content: 'Running tool...',
        tool_calls: [{ id: 'call_old', type: 'function', function: { name: 'run_cmd', arguments: '{}' } }]
      },
      { role: 'tool', name: 'run_cmd', tool_call_id: 'call_old', content: 'Old tool output ' + 'Y'.repeat(400) },
      { role: 'assistant', content: 'Old completed ' + 'Z'.repeat(400) },
      // Recent round with active tool
      { role: 'user', content: 'Recent request' },
      {
        role: 'assistant',
        content: 'Executing recent...',
        tool_calls: [{ id: 'call_new', type: 'function', function: { name: 'run_cmd', arguments: '{}' } }]
      },
      { role: 'tool', name: 'run_cmd', tool_call_id: 'call_new', content: 'Recent tool output' },
      { role: 'assistant', content: 'Recent finished' }
    ]

    const result = await compactor.compactHistory(history)
    expect(result.compacted).toBe(true)

    // Check pair safety: Every tool call in result has its tool result, and vice-versa
    const toolCallIds = new Set<string>()
    const toolResultIds = new Set<string>()

    for (const msg of result.messages) {
      if (msg.tool_calls) {
        for (const tc of msg.tool_calls) {
          toolCallIds.add(tc.id)
        }
      }
      if (msg.role === 'tool' && msg.tool_call_id) {
        toolResultIds.add(msg.tool_call_id)
      }
    }

    for (const id of toolCallIds) {
      expect(toolResultIds.has(id)).toBe(true)
    }
    for (const id of toolResultIds) {
      expect(toolCallIds.has(id)).toBe(true)
    }
  })
})
