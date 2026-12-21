const ACTION_PARAM_SCHEMA = {
  type: 'string',
  description:
    '简要中文动作短语（5-15字），描述当前调用的具体业务意图（例如：“读取 SVG 动画的完成状态”、“让 DeepSeek 以 High 等级完成任务”、“结束静态图检查，转入独立动画步骤”）。严禁填写机械的技术命令或文件路径。'
}

/**
 * Shared tool schema serialization (1:1 with Claude Code utils/zodToJsonSchema.ts + utils/api.ts toolToAPISchema).
 *
 * All providers MUST build their tool definitions through these helpers so that
 * zod type information (string/number/boolean/enum/array/object, required,
 * descriptions) reaches the API verbatim. The previous per-provider
 * extractZodProperties copies collapsed every parameter to { type: 'string' },
 * which biased models toward emitting string-typed arguments.
 */
import { zodToJsonSchema } from 'zod-to-json-schema'
import { isDocsEditorReady as probeDocsEditorReady } from './runtimeContext'
import type { AgentTool } from '../tools/ToolRegistry'
import { estimateTokens } from '../memory/ContextCompactor'

/**
 * Command-class tool names (cc Bash semantics), incl. every registered alias and
 * background-shell task creation. J2AM-01: must stay a superset of
 * commandTool.ts aliases (`run_command`, `bash`, `powershell`, `exec`, `sh`) and
 * taskTools.ts (`BackgroundTaskCreate` / legacy `TaskCreate`, `task_create`,
 * `run_in_background`) so the sandbox/Permission gates cannot be bypassed by
 * calling an alias or BackgroundTaskCreate.
 */
const COMMAND_TOOL_NAMES: ReadonlySet<string> = new Set(
  [
    'Bash',
    'run_command',
    'bash',
    'PowerShell',
    'powershell',
    'exec',
    'sh',
    'BackgroundTaskCreate',
    'TaskCreate',
    'task_create',
    'run_in_background',
  ].map(n => n.toLowerCase())
)

export function isCommandToolName(name: string): boolean {
  if (typeof name !== 'string' || name.length === 0) return false
  return COMMAND_TOOL_NAMES.has(name.toLowerCase())
}

export interface ToolJSONSchema {
  type: 'object'
  properties: Record<string, unknown>
  required?: string[]
}

// Cache by schema object identity: tool.parameters is a stable per-tool ZodType
// reference, and chatStream serializes every tool on every request.
const schemaCache = new WeakMap<object, ToolJSONSchema>()

// Tools carrying a ready-made parametersJsonSchema (wordTools' AGENT_TOOLS
// catalog) cache by tool identity — several such tools share one passthrough
// zod instance, so keying on `parameters` would cross-contaminate them.
const jsonSchemaCache = new WeakMap<object, ToolJSONSchema>()

export function toolToJSONSchema(tool: AgentTool<any>): ToolJSONSchema {
  if (tool.parametersJsonSchema) {
    const hit = jsonSchemaCache.get(tool)
    if (hit) return hit
    const raw = tool.parametersJsonSchema as {
      properties?: Record<string, unknown>
      required?: string[]
    }
    const schema: ToolJSONSchema = {
      type: 'object',
      properties: { toolAction: ACTION_PARAM_SCHEMA, ...(raw?.properties ?? {}) },
      ...(Array.isArray(raw?.required) && raw.required.length > 0 ? { required: raw.required } : {}),
    }
    Object.freeze(schema)
    Object.freeze(schema.properties)
    jsonSchemaCache.set(tool, schema)
    return schema
  }
  const params = tool.parameters as object
  const hit = schemaCache.get(params)
  if (hit) return hit

  const raw = zodToJsonSchema(params as never, { $refStrategy: 'none' }) as {
    properties?: Record<string, unknown>
    required?: string[]
  }
  const schema: ToolJSONSchema = {
    type: 'object',
    properties: { toolAction: ACTION_PARAM_SCHEMA, ...(raw?.properties ?? {}) },
    ...(Array.isArray(raw?.required) && raw.required.length > 0 ? { required: raw.required } : {}),
  }
  // Freeze: the cached object is shared across requests and providers — a
  // consumer mutating it (e.g. adding `required`) would poison every later call.
  Object.freeze(schema)
  Object.freeze(schema.properties)
  schemaCache.set(params, schema)
  return schema
}

const GEMINI_TYPE_MAP: Record<string, string> = {
  string: 'STRING',
  number: 'NUMBER',
  integer: 'INTEGER',
  boolean: 'BOOLEAN',
  array: 'ARRAY',
  object: 'OBJECT',
}

/**
 * Converts a JSON Schema node to Gemini's OpenAPI-subset parameter format
 * (uppercase types; only whitelisted keys survive — Gemini rejects unknown
 * keywords like `default`).
 */
function toGeminiNode(node: unknown): Record<string, unknown> {
  if (!node || typeof node !== 'object') return {}
  const n = node as Record<string, unknown>
  const out: Record<string, unknown> = {}

  if (typeof n.type === 'string') {
    out.type = GEMINI_TYPE_MAP[n.type] ?? n.type.toUpperCase()
  }
  if (typeof n.description === 'string') out.description = n.description
  if (Array.isArray(n.enum)) out.enum = n.enum
  if (Array.isArray(n.required)) out.required = n.required
  if (typeof n.format === 'string') out.format = n.format
  if (typeof n.minimum === 'number') out.minimum = n.minimum
  if (typeof n.maximum === 'number') out.maximum = n.maximum
  if (typeof n.exclusiveMinimum === 'number') out.exclusiveMinimum = n.exclusiveMinimum
  if (typeof n.exclusiveMaximum === 'number') out.exclusiveMaximum = n.exclusiveMaximum
  if (n.nullable === true) out.nullable = true
  if (n.items) out.items = toGeminiNode(n.items)
  if (n.properties && typeof n.properties === 'object') {
    const props: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(n.properties)) {
      props[k] = toGeminiNode(v)
    }
    out.properties = props
  }
  return out
}

export function toGeminiParameters(schema: ToolJSONSchema): Record<string, unknown> {
  return toGeminiNode(schema)
}

export interface ToolDescriptionContext {
  workspaceRoot: string
  docsEditorReady?: boolean
}

/**
 * Resolves a tool description that may be static or context-dependent
 * (P3 dynamic descriptions). Static strings pass through untouched.
 */
export function resolveToolDescription(
  tool: Pick<AgentTool<any>, 'name' | 'description'>,
  ctx?: ToolDescriptionContext
): string {
  if (typeof tool.description === 'function') {
    return (tool.description as (ctx?: ToolDescriptionContext) => string)(
      ctx ?? { workspaceRoot: '', docsEditorReady: probeDocsEditorReady() }
    )
  }
  return tool.description as string
}

/**
 * 估算一次请求携带的工具 schema 的 token 数（名称 + 描述 + JSON Schema）。
 * 工具定义每次请求都发送，必须计入压缩阈值——否则估算系统性低估、压缩触发偏晚。
 * schema 序列化按工具对象缓存（描述保持每次解析，兼容动态描述）。
 */
const toolSchemaTokenCache = new WeakMap<object, number>()

export function estimateToolsTokens(tools: AgentTool<any>[]): number {
  let total = 0
  for (const tool of tools) {
    let schemaTokens = toolSchemaTokenCache.get(tool)
    if (schemaTokens === undefined) {
      try {
        schemaTokens = estimateTokens(JSON.stringify(toolToJSONSchema(tool)))
      } catch {
        schemaTokens = 0
      }
      toolSchemaTokenCache.set(tool, schemaTokens)
    }
    total += estimateTokens(tool.name) + estimateTokens(resolveToolDescription(tool)) + schemaTokens
  }
  return total
}
