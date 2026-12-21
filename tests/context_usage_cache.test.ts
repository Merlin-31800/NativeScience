import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { AgentEngine } from '../src/main/agent/core/AgentEngine'
import { normalizeOpenAIUsage } from '../src/main/agent/providers/LLMProvider'
import type { ILLMProvider } from '../src/main/agent/providers/LLMProvider'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'

describe('normalizeOpenAIUsage — 各家 usage 字段归一', () => {
  it('reads OpenAI prompt_tokens_details.cached_tokens', () => {
    expect(normalizeOpenAIUsage({ prompt_tokens: 1000, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 900 } })).toEqual({
      promptTokens: 1000,
      completionTokens: 20,
      cacheReadTokens: 900
    })
  })

  it('reads DeepSeek prompt_cache_hit_tokens', () => {
    expect(normalizeOpenAIUsage({ prompt_tokens: 500, prompt_cache_hit_tokens: 400 })).toEqual({
      promptTokens: 500,
      completionTokens: undefined,
      cacheReadTokens: 400
    })
  })

  it('returns undefined for empty/unknown usage', () => {
    expect(normalizeOpenAIUsage(undefined)).toBeUndefined()
    expect(normalizeOpenAIUsage({})).toBeUndefined()
    expect(normalizeOpenAIUsage('nope')).toBeUndefined()
  })
})

describe('AgentEngine — 缓存命中统计', () => {
  let tempWorkspace: string

  beforeEach(() => {
    tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cache-stats-'))
  })
  afterEach(() => {
    try {
      fs.rmSync(tempWorkspace, { recursive: true, force: true })
    } catch {
      // ignore
    }
  })

  function usageProvider(promptTokens: number, cacheReadTokens: number): ILLMProvider {
    return {
      async chatStream() {
        return {
          fullThinking: '',
          fullContent: 'ok',
          toolCalls: [],
          usage: { promptTokens, completionTokens: 5, cacheReadTokens }
        }
      }
    }
  }

  it('accumulates hit rate across turns and exposes it on getContextUsage()', async () => {
    const engine = new AgentEngine({
      workspaceRoot: tempWorkspace,
      customMemoryDir: path.join(tempWorkspace, '.nexus', 'memory'),
      customProvider: usageProvider(1000, 900)
    })

    expect(engine.getContextUsage().cache).toBeUndefined()

    await engine.run('first')
    let cache = engine.getContextUsage().cache
    expect(cache?.totalInputTokens).toBe(1000)
    expect(cache?.totalCacheReadTokens).toBe(900)
    expect(cache?.requestCount).toBe(1)
    expect(cache?.hitRate).toBeCloseTo(0.9, 5)
    expect(cache?.latestHitRate).toBeCloseTo(0.9, 5)

    await engine.run('second')
    cache = engine.getContextUsage().cache
    expect(cache?.totalInputTokens).toBe(2000)
    expect(cache?.totalCacheReadTokens).toBe(1800)
    expect(cache?.requestCount).toBe(2)
    expect(cache?.hitRate).toBeCloseTo(0.9, 5)
  })

  it('reports no cache block when the provider sends no usage', async () => {
    const provider: ILLMProvider = {
      async chatStream() {
        return { fullThinking: '', fullContent: 'ok', toolCalls: [] }
      }
    }
    const engine = new AgentEngine({
      workspaceRoot: tempWorkspace,
      customMemoryDir: path.join(tempWorkspace, '.nexus', 'memory'),
      customProvider: provider
    })
    await engine.run('hi')
    expect(engine.getContextUsage().cache).toBeUndefined()
  })
})

describe('AgentEngine — 上下文容量随事件流实时下发', () => {
  let ws: string
  beforeEach(() => { ws = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cu-push-')) })
  afterEach(() => { try { fs.rmSync(ws, { recursive: true, force: true }) } catch { /* ignore */ } })

  it('emits context_usage during a turn (turn start + after each model response)', async () => {
    const provider: ILLMProvider = {
      async chatStream() {
        return {
          fullThinking: '',
          fullContent: 'ok',
          toolCalls: [],
          usage: { promptTokens: 1000, completionTokens: 5, cacheReadTokens: 900 }
        }
      }
    }
    const engine = new AgentEngine({
      workspaceRoot: ws,
      customMemoryDir: path.join(ws, '.nexus', 'memory'),
      customProvider: provider
    })
    const events: import('../src/shared/types').AgentEvent[] = []
    engine.on('event', (e: import('../src/shared/types').AgentEvent) => events.push(e))

    await engine.run('hi')

    const pushes = events.filter((e) => e.type === 'context_usage')
    // 回合起始一次 + 每次模型响应后一次
    expect(pushes.length).toBeGreaterThanOrEqual(2)
    const last = pushes[pushes.length - 1] as Extract<import('../src/shared/types').AgentEvent, { type: 'context_usage' }>
    expect(last.usage.size).toBeGreaterThan(0)
    expect(last.usage.breakdown.length).toBeGreaterThan(0)
    expect(last.usage.cache?.hitRate).toBeCloseTo(0.9, 5)
  })
})
