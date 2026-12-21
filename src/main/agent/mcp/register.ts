import { z } from 'zod'
import type { ToolContentBlock } from '@shared/types'
import { normalizeImageDataUrl } from '../providers/LLMProvider'
import { AgentTool } from '../tools/ToolRegistry'
import type { McpListedTool } from './connection'

/**
 * R7 MCP 注册层（对齐 zcode toMcpToolName + createMcpToolEntry 核心语义）：
 * - 名称消毒：server/tool 名中非法字符折叠为 `_`，保证 mcp__<server>__<tool> 合法
 * - annotation 风险推导：readOnlyHint → 只读（plan 模式可放行）；destructiveHint → 破坏性；
 *   readOnly/idempotent → 并发安全；默认 requiresApproval（走 HITL）
 * - 默认延迟加载（shouldDefer: true）：MCP 工具 schema 不再无条件占用上下文，
 *   经 tool_search 发现后进入 active 集合；alwaysLoad 逃生
 */

/** 对齐 zcode sanitize：非法字符 → `_` 并折叠连续 `_`；空串回退 `unknown`。 */
export function sanitizeMcpNamePart(raw: string): string {
  const sanitized = raw.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_+/g, '_')
  return sanitized || 'unknown'
}

export function toMcpToolName(serverName: string, toolName: string): string {
  return `mcp__${sanitizeMcpNamePart(serverName)}__${sanitizeMcpNamePart(toolName)}`
}

export function describeMcpContentItem(item: { type: string; [key: string]: unknown }): string {
  switch (item.type) {
    case 'text':
      return (item.text as string) ?? ''
    case 'image':
      return `[MCP image content omitted (${String((item as any).mimeType ?? 'image')})]`
    case 'audio':
      return `[MCP audio content omitted]`
    case 'resource_link':
      return `[MCP resource link: ${String((item as any).uri ?? '')}]`
    case 'resource':
      return `[MCP resource: ${String((item as any).uri ?? ((item as any).resource?.uri ?? ''))}]`
    default:
      return JSON.stringify(item)
  }
}

export interface WrapMcpToolOptions {
  /** 来自 server 配置的 alwaysLoad：true 时不延迟加载。 */
  alwaysLoad?: boolean
}

/** 包装一个 MCP tool 定义为 AgentTool（注入 callTool 回调以便测试）。 */
export function wrapMcpTool(
  serverName: string,
  tool: { name: string; description?: string; inputSchema?: Record<string, unknown>; annotations?: McpListedTool['annotations'] },
  callTool: (name: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>,
  options?: WrapMcpToolOptions
): AgentTool {
  const qualified = toMcpToolName(serverName, tool.name)
  const annotations = tool.annotations ?? {}
  const readOnly = annotations.readOnlyHint === true
  const alwaysLoad = options?.alwaysLoad === true
  return {
    name: qualified,
    description: tool.description || `MCP tool ${tool.name} from server ${serverName}`,
    // MCP 工具自带 JSON Schema；我们的 zod 层用 passthrough 放行任意对象，
    // 真正的校验交给远端 server（结构与 cc mcp__ 前缀工具一致）
    parameters: z.object({}).passthrough(),
    parametersJsonSchema: tool.inputSchema,
    isMcp: true,
    mcpInfo: { serverName, toolName: tool.name },
    mcpAnnotations: { ...annotations },
    // annotation 风险推导（对齐 zcode createMcpToolEntry）
    isReadOnly: () => readOnly,
    isConcurrencySafe: () => readOnly || annotations.idempotentHint === true,
    isDestructive: () => annotations.destructiveHint === true,
    requiresApproval: () => !readOnly,
    // 默认延迟加载：经 tool_search 发现后进入 active 集（对齐 zcode shouldDefer 默认）
    shouldDefer: !alwaysLoad,
    alwaysLoad,
    searchHint: `${serverName} ${tool.name} external mcp tool`,
    // 结果预算对齐上游 inline 层（100k）：不超过则完整进入上下文；超过走
    // ToolResultStorage 的"全文落盘 artifact + 预览"双层策略（优于纯截断）
    maxResultSizeChars: 100_000,
    execute: async (args: Record<string, unknown>, context) => {
      const result = (await callTool(tool.name, args, context.signal)) as {
        content?: Array<{ type: string; text?: string; [key: string]: unknown }>
        isError?: boolean
      }
      if (result?.isError) {
        const errText = (result.content ?? [])
          .map((c) => c.text ?? '')
          .join('\n')
        throw new Error(`MCP tool error: ${errText || 'unknown error'}`)
      }
      const content: ToolContentBlock[] = (result?.content ?? []).map((item) => {
        if (item.type === 'image' && typeof item.data === 'string' && typeof item.mimeType === 'string') {
          const mime = item.mimeType.toLowerCase()
          if (['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mime)) {
            const image = normalizeImageDataUrl(`data:${mime};base64,${item.data}`)
            if (image) return { type: 'image', ...image }
          }
        }
        return { type: 'text', text: describeMcpContentItem(item) }
      })
      if (content.some((item) => item.type === 'image')) return { content }
      const text = content.map((item) => item.type === 'text' ? item.text : '').join('\n')
      return text || '(empty MCP tool result)'
    },
  }
}
