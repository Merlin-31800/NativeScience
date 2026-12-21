import { AgentTool } from '../tools/ToolRegistry'
import { ProviderConfig } from '@shared/types'
import { sanitizeConversationHistory } from '../utils/messageSanitizer'
import { resolveToolDescription, toolToJSONSchema } from '../utils/toolSchemas'
import { createProviderWatchdog, fetchWithStreamingRetry } from '../utils/providerHttp'
import { logger } from '../../utils/logger'
import { imageSize } from 'image-size'
import type { ToolContentBlock } from '@shared/types'

export interface LLMMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content?: string
  /** Structured tool output retained alongside the legacy string content. */
  toolContent?: ToolContentBlock[]
  images?: LLMImage[]
  name?: string
  tool_call_id?: string
  tool_calls?: Array<{
    id: string
    type: 'function'
    function: {
      name: string
      arguments: string
    }
  }>
}

export interface LLMImage {
  dataUrl: string
  mimeType: string
  name?: string
}

export const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024

export function splitDataUrl(dataUrl: string): { mimeType: string; data: string } | null {
  const match = /^data:([^;,]+);base64,(.+)$/s.exec(dataUrl)
  return match ? { mimeType: match[1], data: match[2] } : null
}

/** Validate and canonicalize a bounded inline image snapshot before it reaches a provider. */
export function normalizeImageDataUrl(dataUrl: string, maxBytes = MAX_INLINE_IMAGE_BYTES): { dataUrl: string; mimeType: string } | null {
  const decoded = splitDataUrl(dataUrl)
  if (!decoded || !decoded.mimeType.toLowerCase().startsWith('image/')) return null
  const encoded = decoded.data.replace(/\s/g, '')
  if (!encoded || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return null
  const bytes = Buffer.from(encoded, 'base64')
  if (bytes.length === 0 || bytes.length > maxBytes) return null
  try {
    const dimensions = imageSize(bytes)
    if (!dimensions.width || !dimensions.height) return null
  } catch {
    return null
  }
  const canonical = bytes.toString('base64')
  if (canonical.replace(/=+$/, '') !== encoded.replace(/=+$/, '')) return null
  const mimeType = decoded.mimeType.toLowerCase()
  return { dataUrl: `data:${mimeType};base64,${canonical}`, mimeType }
}

export function openAiMessageContent(message: LLMMessage): unknown {
  if (message.role !== 'user' || !message.images?.length) return message.content || ''
  return [
    ...(message.content ? [{ type: 'text', text: message.content }] : []),
    ...message.images.map((image) => ({ type: 'image_url', image_url: { url: image.dataUrl } }))
  ]
}

export interface LLMStreamChunk {
  thinking?: string
  content?: string
  toolCalls?: Array<{
    id: string
    name: string
    arguments: string
  }>
  /**
   * Tool-use blocks that are fully received mid-stream (1:1 with Claude Code's
   * block-level streaming execution). Emitted on content_block_stop /
   * response.output_item.done — lets the query loop start executing tools
   * while the model is still generating. Final toolCalls on the return value
   * remains the source of truth; consumers dedupe by id.
   */
  completedToolCalls?: Array<{
    id: string
    name: string
    arguments: string
  }>
  finishReason?: string
  statusUpdate?: string
}

/** Stable cache identity shared by a root session and its subagents. */
export interface EffectiveEffortResolution {
  requestedEffort: string
  effectiveEffort: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  anthropicThinkingBudgetTokens?: number
}

export function resolveEffectiveEffort(
  effort: string | undefined,
  providerKind: 'anthropic' | 'openai' | 'responses' = 'openai'
): EffectiveEffortResolution | undefined {
  if (!effort) return undefined
  const normalized = effort.trim().toLowerCase()
  if (!normalized) return undefined
  if (normalized === 'max') {
    if (providerKind === 'anthropic') {
      return {
        requestedEffort: effort,
        effectiveEffort: 'max',
        anthropicThinkingBudgetTokens: 24000,
      }
    }
    return {
      requestedEffort: effort,
      effectiveEffort: 'high',
    }
  }
  if (normalized === 'low' || normalized === 'medium' || normalized === 'high' || normalized === 'xhigh') {
    if (providerKind === 'anthropic') {
      const budgetMap: Record<string, number> = {
        low: 4096,
        medium: 10240,
        high: 20480,
        xhigh: 24000,
      }
      return {
        requestedEffort: effort,
        effectiveEffort: normalized,
        anthropicThinkingBudgetTokens: budgetMap[normalized],
      }
    }
    return {
      requestedEffort: effort,
      effectiveEffort: normalized,
    }
  }
  return {
    requestedEffort: effort,
    effectiveEffort: normalized as EffectiveEffortResolution['effectiveEffort'],
  }
}

export interface LLMRequestOptions {
  promptCacheKey?: string
  reasoningEffort?: string
  serviceTier?: string
  /** Preserve the inherited model-visible prefix when this is a full fork. */
  preservePromptPrefix?: boolean
}

export interface ILLMProvider {
  chatStream(
    messages: LLMMessage[],
    tools: AgentTool[],
    onChunk: (chunk: LLMStreamChunk) => void,
    signal?: AbortSignal,
    options?: LLMRequestOptions
  ): Promise<LLMStreamResult>
}

/** 归一化后的 token 用量（各家字段名不同）。 */
export interface LLMUsage {
  promptTokens?: number
  completionTokens?: number
  /** 命中缓存的输入 token（Anthropic cache_read_input_tokens / OpenAI cached_tokens / DeepSeek prompt_cache_hit_tokens）。 */
  cacheReadTokens?: number
  /** 写入缓存的输入 token（Anthropic cache_creation_input_tokens）。 */
  cacheWriteTokens?: number
}

export interface LLMStreamResult {
  fullThinking: string
  fullContent: string
  toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>
  usage?: LLMUsage
}

export class OpenAICompatibleProvider implements ILLMProvider {
  constructor(private config: ProviderConfig) {}

  async chatStream(
    messages: LLMMessage[],
    tools: AgentTool[],
    onChunk: (chunk: LLMStreamChunk) => void,
    signal?: AbortSignal,
    options?: LLMRequestOptions
  ): Promise<{
    fullThinking: string
    fullContent: string
    toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>
  }> {
    const baseURL = (this.config.baseURL || 'https://api.openai.com/v1').replace(/\/+$/, '')
    const url = baseURL.endsWith('/chat/completions') ? baseURL : `${baseURL}/chat/completions`


    const formattedTools = tools.map((tool) => ({
      type: 'function',
      function: {
        name: tool.name,
        description: resolveToolDescription(tool),
        parameters: toolToJSONSchema(tool)
      }
    }))

    const sanitizedMessages = sanitizeConversationHistory(messages)

    const body: Record<string, any> = {
      model: this.config.model,
      messages: sanitizedMessages.map((message) => {
        const { images: _images, toolContent: _toolContent, ...legacyMessage } = message
        return { ...legacyMessage, content: openAiMessageContent(message) }
      }),
      stream: true,
      // 让服务端在末块回传 usage（缓存命中率等统计依赖它）
      stream_options: { include_usage: true },
      temperature: this.config.temperature ?? 0.2
    }
    // 思考强度：仅显式设置时携带（需模型支持；不支持的模型接口可能报参数错误，UI 有提示）
    // OpenAI-compatible gateways that support prompt caching commonly accept
    // this field; unknown providers simply ignore it at the HTTP boundary.
    if (options?.promptCacheKey) (body as any).prompt_cache_key = options.promptCacheKey
    const resolvedEffort = resolveEffectiveEffort(options?.reasoningEffort ?? this.config.reasoningEffort, 'openai')
    if (resolvedEffort) {
      ;(body as any).reasoning_effort = resolvedEffort.effectiveEffort
    }
    if (options?.serviceTier) (body as any).service_tier = options.serviceTier

    if (formattedTools.length > 0) {
      body.tools = formattedTools
      body.tool_choice = 'auto'
    }

    logger.info('OpenAICompatibleProvider', `Initiating request to ${url}`, {
      model: this.config.model,
      messageCount: sanitizedMessages.length
    })

    const wd = createProviderWatchdog(signal)
    const response = await fetchWithStreamingRetry({
      url,
      init: {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.config.apiKey}`
        },
        body: JSON.stringify(body)
      },
      provider: 'OpenAICompatibleProvider',
      model: this.config.model,
      onStatusUpdate: (message) => onChunk({ statusUpdate: message }),
      signal: wd.signal
    })

    if (!response.body) {
      throw new Error('LLM response body is empty.')
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder('utf-8')
    let buffer = ''

    let fullThinking = ''
    let fullContent = ''
    let capturedUsage: LLMUsage | undefined
    const toolCallsMap = new Map<number, { id: string; name: string; argsStr: string }>()

    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      wd.touch()

      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() || ''

      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed || trimmed.startsWith(':')) continue
        if (trimmed === 'data: [DONE]') continue

        if (trimmed.startsWith('data: ')) {
          try {
            const data = JSON.parse(trimmed.slice(6))
            // usage 常出现在不含 choices 的末块——先于 delta 守卫解析
            if (data.usage) capturedUsage = normalizeOpenAIUsage(data.usage)
            const choice = data.choices?.[0]
            const delta = choice?.delta

            if (!delta) continue

            // 1. Thinking content (e.g. DeepSeek R1 / Claude thinking / o3-mini reasoning)
            const thinkingDelta = delta.reasoning_content || delta.reasoning || delta.thinking || ''
            if (thinkingDelta) {
              fullThinking += thinkingDelta
              onChunk({ thinking: thinkingDelta })
            }

            // 2. Normal text content
            const contentDelta = delta.content || ''
            if (contentDelta) {
              fullContent += contentDelta
              onChunk({ content: contentDelta })
            }

            // 3. Tool Calls streaming
            if (delta.tool_calls && Array.isArray(delta.tool_calls)) {
              for (const tc of delta.tool_calls) {
                const index = tc.index ?? 0
                if (!toolCallsMap.has(index)) {
                  toolCallsMap.set(index, {
                    id: tc.id || `call_${Date.now()}_${index}`,
                    name: tc.function?.name || '',
                    argsStr: ''
                  })
                } else if (tc.function?.name && !toolCallsMap.get(index)!.name) {
                  toolCallsMap.get(index)!.name = tc.function.name
                }

                const current = toolCallsMap.get(index)!
                if (tc.id) current.id = tc.id
                if (tc.function?.arguments) current.argsStr += tc.function.arguments

                onChunk({
                  toolCalls: [
                    {
                      id: current.id,
                      name: current.name,
                      arguments: current.argsStr
                    }
                  ]
                })
              }
            }
          } catch {
            // Ignore parse errors on partial chunks
          }
        }
      }
    }

    const parsedToolCalls = Array.from(toolCallsMap.values()).map((tc) => {
      let argsObj = {}
      try {
        argsObj = JSON.parse(tc.argsStr || '{}')
      } catch {
        argsObj = { raw: tc.argsStr }
      }
      return {
        id: tc.id,
        name: tc.name,
        arguments: argsObj
      }
    })

    logger.info('OpenAICompatibleProvider', `Stream completed (thinking: ${fullThinking.length} chars, content: ${fullContent.length} chars, tools: ${parsedToolCalls.length})`)

    return {
      fullThinking,
      fullContent,
      toolCalls: parsedToolCalls,
      ...(capturedUsage ? { usage: capturedUsage } : {})
    }
  }
}

/** 归一化 OpenAI 兼容 usage：cached_tokens（OpenAI）/ prompt_cache_hit_tokens（DeepSeek）。 */
export function normalizeOpenAIUsage(usage: unknown): LLMUsage | undefined {
  if (!usage || typeof usage !== 'object') return undefined
  const raw = usage as Record<string, any>
  const promptTokens = typeof raw.prompt_tokens === 'number' ? raw.prompt_tokens : undefined
  const completionTokens = typeof raw.completion_tokens === 'number' ? raw.completion_tokens : undefined
  const cacheReadTokens =
    (typeof raw.prompt_tokens_details?.cached_tokens === 'number' ? raw.prompt_tokens_details.cached_tokens : undefined) ??
    (typeof raw.prompt_cache_hit_tokens === 'number' ? raw.prompt_cache_hit_tokens : undefined)
  if (promptTokens === undefined && completionTokens === undefined && cacheReadTokens === undefined) return undefined
  return { promptTokens, completionTokens, cacheReadTokens }
}

// Mock Provider for Unit & Integration Testing (evidence-driven)
export class MockLLMProvider implements ILLMProvider {
  private responses: Array<{
    thinking?: string
    content?: string
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>
  }> = []

  queueResponse(response: {
    thinking?: string
    content?: string
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>
  }) {
    this.responses.push(response)
  }

  async chatStream(
    _messages: LLMMessage[],
    _tools: AgentTool[],
    onChunk: (chunk: LLMStreamChunk) => void
  ) {
    const resp = this.responses.shift() || {
      thinking: 'Thinking about the request...',
      content: 'Default mock response.'
    }

    if (resp.thinking) {
      onChunk({ thinking: resp.thinking })
    }
    if (resp.content) {
      onChunk({ content: resp.content })
    }
    if (resp.toolCalls) {
      onChunk({
        toolCalls: resp.toolCalls.map((tc) => ({
          id: tc.id,
          name: tc.name,
          arguments: JSON.stringify(tc.arguments)
        })),
        completedToolCalls: resp.toolCalls.map((tc) => ({
          id: tc.id,
          name: tc.name,
          arguments: JSON.stringify(tc.arguments)
        }))
      })
    }

    return {
      fullThinking: resp.thinking || '',
      fullContent: resp.content || '',
      toolCalls: resp.toolCalls || []
    }
  }
}
