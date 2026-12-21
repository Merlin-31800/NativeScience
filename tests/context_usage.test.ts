import { describe, it, expect } from 'bun:test'
import { z } from 'zod'
import { buildContextUsage, CONTEXT_USAGE_ORDER } from '../src/main/agent/memory/contextUsage'
import { DEFAULT_CONTEXT_WINDOW_TOKENS } from '../src/main/agent/memory/ContextCompactor'
import type { AgentTool } from '../src/main/agent/tools/ToolRegistry'

function tool(name: string, description: string, isMcp = false): AgentTool {
  return {
    name,
    description,
    parameters: z.object({ q: z.string() }),
    isMcp,
    isReadOnly: () => true,
    isConcurrencySafe: () => true,
    execute: async () => ''
  } as unknown as AgentTool
}

describe('buildContextUsage — 分来源上下文用量（对齐 ZCode chat.contextUsage）', () => {
  it('aggregates chars per source in the fixed order and drops empty sources', () => {
    const usage = buildContextUsage({
      windowTokens: 200_000,
      baseSystemPrompt: 'B'.repeat(100),
      projectInstructions: 'P'.repeat(50),
      skills: 'S'.repeat(20),
      memory: 'M'.repeat(30),
      history: [
        { role: 'system', content: 'B'.repeat(100) },
        { role: 'user', content: 'U'.repeat(10) }
      ],
      tools: [tool('Read', 'read a file'), tool('mcp__x__y', 'mcp tool', true)]
    })

    expect(usage.size).toBe(200_000)
    expect(usage.used).toBeGreaterThan(0)

    // tool_prompt 恒为 0 → 被过滤；其余按固定顺序
    expect(usage.breakdown.map((segment) => segment.source)).toEqual([
      'messages',
      'system_prompt',
      'meta_user_context',
      'skills',
      'system_tool_schemas',
      'mcp_tool_schemas'
    ])

    const bySource = Object.fromEntries(usage.breakdown.map((segment) => [segment.source, segment.chars]))
    expect(bySource.messages).toBe(10) // system 不计入 messages
    expect(bySource.system_prompt).toBe(100)
    expect(bySource.meta_user_context).toBe(80) // 项目指令 + 记忆
    expect(bySource.skills).toBe(20)
    expect(bySource.system_tool_schemas).toBeGreaterThan(0)
    expect(bySource.mcp_tool_schemas).toBeGreaterThan(0)
  })

  it('counts tool_call arguments in the messages bucket', () => {
    const usage = buildContextUsage({
      windowTokens: 1000,
      baseSystemPrompt: '',
      projectInstructions: '',
      skills: '',
      memory: '',
      history: [
        {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: '1', type: 'function', function: { name: 'Read', arguments: '{"file_path":"a"}' } }]
        }
      ],
      tools: []
    })
    const messages = usage.breakdown.find((segment) => segment.source === 'messages')
    expect(messages?.chars).toBe('Read'.length + '{"file_path":"a"}'.length)
  })

  it('falls back to the default window when none is resolved', () => {
    const usage = buildContextUsage({
      baseSystemPrompt: 'x',
      projectInstructions: '',
      skills: '',
      memory: '',
      history: [],
      tools: []
    })
    expect(usage.size).toBe(DEFAULT_CONTEXT_WINDOW_TOKENS)
  })

  it('keeps the canonical source order stable', () => {
    expect(CONTEXT_USAGE_ORDER).toEqual([
      'messages',
      'system_prompt',
      'meta_user_context',
      'skills',
      'tool_prompt',
      'system_tool_schemas',
      'mcp_tool_schemas'
    ])
  })
})
