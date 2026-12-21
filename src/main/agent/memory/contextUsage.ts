import type { AgentTool } from '../tools/ToolRegistry'
import type { LLMMessage } from '../providers/LLMProvider'
import type { ContextUsage, ContextUsageSegment, ContextUsageSource } from '../../../shared/types'
import { DEFAULT_CONTEXT_WINDOW_TOKENS, estimateConversationTokens } from './ContextCompactor'
import { estimateToolsTokens, resolveToolDescription, toolToJSONSchema } from '../utils/toolSchemas'

/**
 * 上下文容量分来源统计（对齐 ZCode `chat.contextUsage`）：
 * 与压缩阈值同源——`used` = 消息估算 + 工具 schema 估算；`breakdown` 按来源聚合 chars。
 * 分类固定顺序与 ZCode 一致（messages → system_prompt → meta_user_context → skills →
 * tool_prompt → system_tool_schemas → mcp_tool_schemas）。
 */
export const CONTEXT_USAGE_ORDER: ContextUsageSource[] = [
  'messages',
  'system_prompt',
  'meta_user_context',
  'skills',
  'tool_prompt',
  'system_tool_schemas',
  'mcp_tool_schemas'
]

export interface ContextUsageParts {
  windowTokens?: number
  /** 基础身份提示（不含项目指令/skills/memory）。 */
  baseSystemPrompt: string
  /** 项目指令段（含 @import / rules）。 */
  projectInstructions: string
  skills: string
  /** 记忆段（MEMORY.md 索引或摘要）。 */
  memory: string
  history: LLMMessage[]
  tools: AgentTool<any>[]
}

function toolChars(tool: AgentTool<any>): number {
  let chars = tool.name.length + resolveToolDescription(tool).length
  try {
    chars += JSON.stringify(toolToJSONSchema(tool)).length
  } catch {
    // schema 不可序列化 → 只计名称与描述
  }
  return chars
}

function messageChars(messages: LLMMessage[]): number {
  let chars = 0
  for (const message of messages) {
    if (message.role === 'system') continue
    if (typeof message.content === 'string') chars += message.content.length
    if (message.tool_calls) {
      for (const call of message.tool_calls) chars += call.function.name.length + call.function.arguments.length
    }
  }
  return chars
}

export function buildContextUsage(parts: ContextUsageParts): ContextUsage {
  const systemTools = parts.tools.filter((tool) => !tool.isMcp)
  const mcpTools = parts.tools.filter((tool) => tool.isMcp)

  const bySource: Record<ContextUsageSource, number> = {
    messages: messageChars(parts.history),
    system_prompt: parts.baseSystemPrompt.length,
    meta_user_context: parts.projectInstructions.length + parts.memory.length,
    skills: parts.skills.length,
    tool_prompt: 0,
    system_tool_schemas: systemTools.reduce((total, tool) => total + toolChars(tool), 0),
    mcp_tool_schemas: mcpTools.reduce((total, tool) => total + toolChars(tool), 0)
  }

  const breakdown: ContextUsageSegment[] = CONTEXT_USAGE_ORDER.map((source) => ({
    source,
    chars: bySource[source]
  })).filter((segment) => segment.chars > 0)

  return {
    used: estimateConversationTokens(parts.history) + estimateToolsTokens(parts.tools),
    size: parts.windowTokens && parts.windowTokens > 0 ? parts.windowTokens : DEFAULT_CONTEXT_WINDOW_TOKENS,
    breakdown
  }
}
