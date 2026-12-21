import { describe, it, expect } from 'bun:test'
import { z } from 'zod'
import { resolveContextWindowTokens, TAG_1M_CONTEXT_WINDOW } from '../src/main/agent/providers/contextWindow'
import { estimateToolsTokens } from '../src/main/agent/utils/toolSchemas'
import {
  ContextCompactor,
  estimateConversationTokens,
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  AUTO_COMPACT_PERCENT
} from '../src/main/agent/memory/ContextCompactor'
import { AgentEngine } from '../src/main/agent/core/AgentEngine'
import { createDefaultAgentEngine } from '../src/main/agent'
import {
  parseContextWindowTag,
  resolveModelContextWindow,
  effectiveContextWindow,
  formatContextWindow,
  contextWindowTier,
  isContextWindowTag,
  DEFAULT_CONTEXT_WINDOW_TOKENS as SHARED_DEFAULT_WINDOW
} from '../src/shared/models'
import { InstructionResolver } from '../src/main/agent/memory/InstructionResolver'
import { MockLLMProvider } from '../src/main/agent/providers/LLMProvider'
import type { ProviderConfig } from '../src/shared/types'
import type { AgentTool } from '../src/main/agent/tools/ToolRegistry'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'

function tool(name: string, description: string, props: Record<string, unknown> = {}): AgentTool {
  return {
    name,
    description,
    parameters: z.object(props as Record<string, z.ZodTypeAny>),
    isReadOnly: () => true,
    isConcurrencySafe: () => true,
    execute: async () => ''
  } as unknown as AgentTool
}

describe('shared/models 窗口工具', () => {
  it('parses window tags (M/K, incl. decimals and case)', () => {
    expect(parseContextWindowTag(['1M'])).toBe(1_000_000)
    expect(parseContextWindowTag(['128K', 'High'])).toBe(128_000)
    expect(parseContextWindowTag(['8K'])).toBe(8_000)
    expect(parseContextWindowTag(['1.5M'])).toBe(1_500_000)
    expect(parseContextWindowTag(['1m'])).toBe(1_000_000)
    expect(parseContextWindowTag(['High', 'Fast'])).toBeUndefined()
    expect(isContextWindowTag('200K')).toBe(true)
    expect(isContextWindowTag('Coding')).toBe(false)
  })

  it('prefers the explicit window over the tag', () => {
    expect(resolveModelContextWindow({ contextWindowTokens: 200_000, tags: ['1M'] })).toBe(200_000)
    expect(resolveModelContextWindow({ tags: ['1M'] })).toBe(1_000_000)
    expect(resolveModelContextWindow({ tags: [] })).toBeUndefined()
    expect(resolveModelContextWindow(undefined)).toBeUndefined()
  })

  it('falls back to the default and flags known=false', () => {
    expect(effectiveContextWindow({ tags: ['1M'] })).toEqual({ tokens: 1_000_000, known: true })
    expect(effectiveContextWindow({ tags: ['High'] })).toEqual({ tokens: SHARED_DEFAULT_WINDOW, known: false })
  })

  it('formats and tiers windows', () => {
    expect(formatContextWindow(1_000_000)).toBe('1M')
    expect(formatContextWindow(200_000)).toBe('200K')
    expect(formatContextWindow(8_000)).toBe('8K')
    expect(contextWindowTier(8_000)).toBe('small')
    expect(contextWindowTier(128_000)).toBe('medium')
    expect(contextWindowTier(1_000_000)).toBe('large')
  })
})

describe('resolveContextWindowTokens — 窗口随模型', () => {
  const config = (over: Partial<ProviderConfig>): ProviderConfig => over as ProviderConfig

  it('prefers the active model explicit contextWindowTokens', () => {
    expect(
      resolveContextWindowTokens(
        config({
          activeProviderId: 'p1',
          activeModelId: 'big',
          providers: [
            {
              id: 'p1',
              name: 'P1',
              enabled: true,
              baseURL: '',
              apiKey: '',
              apiFormat: 'chat_completions',
              models: [
                { id: 'small', name: 'S', enabled: true, contextWindowTokens: 32_000 },
                { id: 'big', name: 'B', enabled: true, contextWindowTokens: 200_000 }
              ]
            }
          ]
        })
      )
    ).toBe(200_000)
  })

  it("infers 1M from the model's '1M' tag", () => {
    expect(
      resolveContextWindowTokens(
        config({
          activeProviderId: 'p1',
          activeModelId: 'm',
          providers: [
            {
              id: 'p1',
              name: 'P1',
              enabled: true,
              baseURL: '',
              apiKey: '',
              apiFormat: 'chat_completions',
              models: [{ id: 'm', name: 'M', enabled: true, tags: ['1M'] }]
            }
          ]
        })
      )
    ).toBe(TAG_1M_CONTEXT_WINDOW)
  })

  it('falls back to the ProviderConfig-level window, then undefined', () => {
    expect(resolveContextWindowTokens(config({ contextWindowTokens: 64_000 }))).toBe(64_000)
    expect(resolveContextWindowTokens(config({}))).toBeUndefined()
    expect(resolveContextWindowTokens(undefined)).toBeUndefined()
  })

  it('ignores non-positive values', () => {
    expect(resolveContextWindowTokens(config({ contextWindowTokens: 0 }))).toBeUndefined()
  })
})

describe('estimateToolsTokens — 工具 schema 计入估算', () => {
  it('is zero for an empty tool set and grows with schema size', () => {
    expect(estimateToolsTokens([])).toBe(0)
    const small = estimateToolsTokens([tool('a', 'short')])
    const big = estimateToolsTokens([
      tool('b', 'x'.repeat(2000), { q: z.string().describe('y'.repeat(2000)) })
    ])
    expect(small).toBeGreaterThan(0)
    expect(big).toBeGreaterThan(small)
  })
})

describe('ContextCompactor — 阈值计入工具 schema', () => {
  it('adds the tools estimate to active context tokens', () => {
    const messages = [{ role: 'user' as const, content: 'hello' }]
    const without = new ContextCompactor({ contextWindowTokens: 128_000 })
    const withTools = new ContextCompactor({ contextWindowTokens: 128_000, toolsTokenEstimate: () => 5_000 })

    const base = without.tokenStatus(messages).activeContextTokens
    expect(withTools.tokenStatus(messages).activeContextTokens).toBe(base + 5_000)
    expect(without.tokenStatus(messages).activeContextTokens).toBe(estimateConversationTokens(messages))
  })

  it('can flip needsCompaction once tools push the total over the limit', () => {
    const messages = [{ role: 'user' as const, content: 'x'.repeat(100) }]
    const limit = Math.floor((1_000 * AUTO_COMPACT_PERCENT) / 100) // window 1000 → limit 900
    const small = new ContextCompactor({ contextWindowTokens: 1_000 })
    expect(small.needsCompaction(messages)).toBe(false)
    const smallWithTools = new ContextCompactor({ contextWindowTokens: 1_000, toolsTokenEstimate: () => limit })
    expect(smallWithTools.needsCompaction(messages)).toBe(true)
  })

  it('treats a throwing tools estimator as zero', () => {
    const c = new ContextCompactor({
      contextWindowTokens: 128_000,
      toolsTokenEstimate: () => {
        throw new Error('boom')
      }
    })
    expect(c.tokenStatus([{ role: 'user', content: 'hi' }]).activeContextTokens).toBeGreaterThan(0)
  })
})

describe('AgentEngine — provider 窗口接线到压缩器', () => {
  let tempWorkspace: string
  function makeEngine(providerConfig?: ProviderConfig) {
    tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-ctxwin-'))
    return new AgentEngine({
      workspaceRoot: tempWorkspace,
      customMemoryDir: path.join(tempWorkspace, '.nexus', 'memory'),
      customProvider: new MockLLMProvider(),
      providerConfig
    })
  }

  it('defaults to the 128k window when nothing is configured', () => {
    const engine = makeEngine()
    expect((engine.getCompactor() as any).autoCompactTokenLimit).toBe(
      Math.floor((DEFAULT_CONTEXT_WINDOW_TOKENS * AUTO_COMPACT_PERCENT) / 100)
    )
    fs.rmSync(tempWorkspace, { recursive: true, force: true })
  })

  it('uses the active model window from providerConfig', () => {
    const engine = makeEngine({
      activeProviderId: 'p1',
      activeModelId: 'm',
      providers: [
        {
          id: 'p1',
          name: 'P1',
          enabled: true,
          baseURL: '',
          apiKey: '',
          apiFormat: 'chat_completions',
          models: [{ id: 'm', name: 'M', enabled: true, contextWindowTokens: 200_000 }]
        }
      ]
    } as ProviderConfig)
    expect((engine.getCompactor() as any).autoCompactTokenLimit).toBe(Math.floor((200_000 * AUTO_COMPACT_PERCENT) / 100))
    fs.rmSync(tempWorkspace, { recursive: true, force: true })
  })

  // 回归守卫：删掉 buildCompactor 里的 toolsTokenEstimate 注入行，本用例必须失败
  it('wires the tool-schema estimate into the engine compactor (regression guard)', () => {
    tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-ctxwin-'))
    const engine = createDefaultAgentEngine({
      workspaceRoot: tempWorkspace,
      customMemoryDir: path.join(tempWorkspace, '.nexus', 'memory')
    })
    // 空消息下仍 > 0 —— 只有工具 schema 被计入才可能
    expect(engine.getCompactor().tokenStatus([]).activeContextTokens).toBeGreaterThan(0)
    fs.rmSync(tempWorkspace, { recursive: true, force: true })
  })
})

describe('InstructionResolver — largeContext 跟随窗口', () => {
  let ws: string
  function setup(): void {
    ws = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-ctxwin-res-'))
    fs.mkdirSync(path.join(ws, '.git'), { recursive: true })
    // 50k 字符：> 40k 默认按需上限，< 200k largeContext 上限
    fs.writeFileSync(path.join(ws, 'big.md'), 'H\n' + 'Z'.repeat(50_000) + '\nTAIL', 'utf-8')
    fs.writeFileSync(path.join(ws, 'NEXUS.md'), '@big.md', 'utf-8')
  }

  it('caps imported files at 40k by default', () => {
    setup()
    const resolved = new InstructionResolver({ workspaceRoot: ws, configDir: path.join(ws, 'cfg') }).resolve()
    expect(resolved[0].content).not.toContain('TAIL')
    expect(resolved[0].content).toContain('truncated to 40000 chars')
    fs.rmSync(ws, { recursive: true, force: true })
  })

  it('widens the on-demand cap to 200k when largeContext is on', () => {
    setup()
    const resolved = new InstructionResolver({ workspaceRoot: ws, configDir: path.join(ws, 'cfg'), largeContext: true }).resolve()
    expect(resolved[0].content).toContain('TAIL')
    expect(resolved[0].content).not.toContain('truncated to 40000 chars')
    fs.rmSync(ws, { recursive: true, force: true })
  })
})
