import { randomUUID } from 'node:crypto'
import type { AgentMessage, AgentToolCall, AgentToolDef } from '../../../packages/agent-core'
import { streamCodexAppServer } from '../../../packages/ai-provider/codex-app-server'
import { clampMaxOutputTokens } from '../../../packages/ai-provider/providers'
import { toolContentToText } from '../../../shared/types'
import type { AgentTool } from '../tools/ToolRegistry'
import { sanitizeConversationHistory } from '../utils/messageSanitizer'
import { resolveToolDescription, toolToJSONSchema } from '../utils/toolSchemas'
import {
  normalizeImageDataUrl,
  splitDataUrl,
  type ILLMProvider,
  type LLMMessage,
  type LLMStreamChunk,
  type LLMStreamResult,
} from './LLMProvider'

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function history(messages: LLMMessage[]) {
  const instructions: string[] = []
  const events: AgentMessage[] = []
  const usedIds = new Set<string>()
  const pending = new Map<string, string>()
  for (const msg of sanitizeConversationHistory(messages)) {
    const text = msg.content ?? ''
    switch (msg.role) {
      case 'system':
        instructions.push(text)
        break
      case 'user': {
        const images = msg.images?.map(({ dataUrl }) => {
          const normalized = normalizeImageDataUrl(dataUrl)
          const image = normalized && splitDataUrl(normalized.dataUrl)
          if (!image) throw new Error('Codex 无法读取图片，请检查图片格式和大小。')
          return { base64: image.data, mime: image.mimeType }
        })
        events.push({ role: 'user', text, ...(images?.length ? { images } : {}) })
        break
      }
      case 'assistant': {
        const toolCalls = msg.tool_calls?.map(({ id, function: fn }) => {
          let input: unknown
          try {
            input = JSON.parse(fn.arguments || '{}')
          } catch {
            throw new Error('Codex 无法解析历史工具参数。')
          }
          if (!isObject(input) || pending.has(id)) throw new Error('Codex 工具历史无效。')
          pending.set(id, fn.name)
          usedIds.add(id)
          return { id, name: fn.name, input }
        })
        events.push({ role: 'assistant', text, ...(toolCalls?.length ? { toolCalls } : {}) })
        break
      }
      case 'tool': {
        const id = msg.tool_call_id
        const name = id && pending.get(id)
        if (!name || !id) break
        pending.delete(id)
        const result = { id, name, output: text || toolContentToText(msg.toolContent) }
        const previous = events.at(-1)
        if (previous?.role === 'tool') previous.results.push(result)
        else events.push({ role: 'tool', results: [result] })
      }
    }
  }
  return { system: instructions.join('\n\n'), events, usedIds }
}

/** The host query loop alone dispatches tool requests and enforces the approval gate. */
export class CodexProvider implements ILLMProvider {
  constructor(
    private readonly model: string,
    private readonly maxTokens?: number,
  ) {}

  async chatStream(
    messages: LLMMessage[],
    tools: AgentTool[],
    onChunk: (chunk: LLMStreamChunk) => void,
    signal = new AbortController().signal,
  ): Promise<LLMStreamResult> {
    signal.throwIfAborted()
    const model = this.model.trim()
    if (!model) throw new Error('请先在模型设置中选择可用的 Codex 模型。')
    const { system, events, usedIds } = history(messages)
    const definitions: AgentToolDef[] = tools.map((tool) => ({
      name: tool.name,
      description: resolveToolDescription(tool),
      inputSchema: { ...toolToJSONSchema(tool) },
    }))
    let fullContent = ''
    const requested: AgentToolCall[] = []
    // promptCacheKey can be shared between forks. Use ephemeral threads with
    // only the caller-supplied history, never a shared login's prior turns.
    await streamCodexAppServer(
      { model, apiKey: '' },
      system,
      events,
      definitions,
      clampMaxOutputTokens(this.maxTokens),
      {
        signal,
        onDelta: (content) => {
          if (signal.aborted || !content) return
          fullContent += content
          onChunk({ content })
        },
        onToolCall: (call) => requested.push(call),
      },
    )
    signal.throwIfAborted()

    // Validate the whole batch before giving any request to StreamingToolExecutor.
    const allowed = new Set(definitions.map((t) => t.name))
    const seen = new Set<string>()
    const toolCalls = requested.map((call) => {
      if (
        !allowed.has(call.name) ||
        call.truncated ||
        call.inputError ||
        !isObject(call.input) ||
        !call.id ||
        seen.has(call.id)
      ) {
        throw new Error('Codex 工具请求无效，本轮未执行任何操作。')
      }
      seen.add(call.id)
      // Structured output ids may restart on each new Codex turn. Never reuse
      // a prior grant's id, or let an unbounded model string become an IPC id.
      const id =
        !usedIds.has(call.id) && /^[a-zA-Z0-9_-]{1,96}$/.test(call.id) ? call.id : 'codex-' + randomUUID()
      usedIds.add(id)
      // toolToJSONSchema adds a display label to every provider schema.
      // Keep it outside the strictly validated Word command and its permission digest.
      if (call.name.startsWith('docx_') && Object.hasOwn(call.input, 'toolAction')) {
        const { toolAction, ...args } = call.input
        if (typeof toolAction !== 'string') throw new Error('Codex 工具说明格式无效。')
        return { id, name: call.name, arguments: args }
      }
      return { id, name: call.name, arguments: call.input }
    })
    if (!fullContent && !toolCalls.length) throw new Error('Codex 未返回内容。')
    return { fullContent, fullThinking: '', toolCalls }
  }
}
