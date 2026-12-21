import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { z } from 'zod'
import { findWorktreeRoot } from '../skills/roots'

/**
 * R7 MCP 多作用域配置（对齐 zcode config schema + scope merge，核心版）：
 * - 项目级 <ws>/.nexus/mcp.json（保留）+ <ws>/.agents/mcp.json（生态兼容）
 * - 用户级 ~/.nexus/mcp.json + ~/.agents/mcp.json（生态兼容）
 * - 同名 server 项目级覆盖用户级；解析/校验失败产出诊断而非静默吞掉。
 * 文件格式兼容 `{ "mcpServers": {...} }` 包装与裸 map 两种写法。
 */

const baseFields = {
  enabled: z.boolean().optional(),
  alwaysLoad: z.boolean().optional(),
  timeoutMs: z.number().int().positive().optional(),
}

const stdioFields = {
  command: z.string().min(1),
  args: z.array(z.string()).optional(),
  env: z.record(z.string()).optional(),
  cwd: z.string().optional(),
}

export const mcpStdioServerSchema = z
  .object({ type: z.literal('stdio'), ...stdioFields, ...baseFields })
  .strict()

export const mcpHttpServerSchema = z
  .object({ type: z.literal('http'), url: z.string().min(1), headers: z.record(z.string()).optional(), ...baseFields })
  .strict()

export const mcpSseServerSchema = z
  .object({ type: z.literal('sse'), url: z.string().min(1), headers: z.record(z.string()).optional(), ...baseFields })
  .strict()

const anyServerSchema = z.union([mcpStdioServerSchema, mcpHttpServerSchema, mcpSseServerSchema])

/**
 * 兼容迁移（对齐上游 normalizeMcpServerConfigInput 核心子集）：
 * 缺 `type` 时按 `command` 存在与否推断 stdio/http；`enable` → `enabled`；
 * `remote` → http、`http_headers` → headers、`environment` → env、`timeout` → timeoutMs；
 * `startup_timeout_sec` 已并入统一超时，消费掉即可。
 */
const normalizingSchema = z.preprocess((raw) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  const input = { ...(raw as Record<string, unknown>) }
  if (input.type === 'remote') input.type = 'http'
  if (input.type === undefined || input.type === null) {
    ;(input as any).type = input.command !== undefined ? 'stdio' : 'http'
  }
  if (input.enable !== undefined && input.enabled === undefined) {
    ;(input as any).enabled = input.enable
    delete input.enable
  }
  if (input.headers === undefined && input.http_headers !== undefined) {
    input.headers = input.http_headers
  }
  delete input.http_headers
  if (input.env === undefined && input.environment !== undefined) {
    input.env = input.environment
  }
  delete input.environment
  if (input.timeoutMs === undefined && typeof input.timeout === 'number') {
    input.timeoutMs = input.timeout
  }
  delete input.timeout
  delete input.startup_timeout_sec
  return input
}, anyServerSchema)

export type McpStdioServerConfig = z.infer<typeof mcpStdioServerSchema>
export type McpHttpServerConfig = z.infer<typeof mcpHttpServerSchema>
export type McpSseServerConfig = z.infer<typeof mcpSseServerSchema>
export type McpResolvedServer = McpStdioServerConfig | McpHttpServerConfig | McpSseServerConfig

export type McpConfigScope = 'project' | 'user'

export interface McpConfigDiagnostic {
  file: string
  error: string
}

export interface McpInvalidServer {
  name: string
  file: string
  error: string
}

export interface McpConfigLoadResult {
  servers: Array<{ name: string; scope: McpConfigScope; config: McpResolvedServer }>
  invalid: McpInvalidServer[]
  diagnostics: McpConfigDiagnostic[]
}

interface McpConfigFile {
  mcpServers?: Record<string, unknown>
  [name: string]: unknown
}

function readConfigFile(file: string): Record<string, unknown> | undefined {
  try {
    if (!fs.existsSync(file)) return undefined
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    return parsed as Record<string, unknown>
  } catch (err: any) {
    throw new Error(`failed to parse ${file}: ${err?.message ?? err}`)
  }
}

/** zod union 报错对用户不友好；先做人工字段检查给出可操作的提示。 */
function describeInvalidServer(value: unknown, zodError: string): string {
  if (!value || typeof value !== 'object') return zodError
  const raw = value as Record<string, unknown>
  const commandMissing = raw.command === undefined || raw.command === ''
  const urlMissing = raw.url === undefined || raw.url === ''
  if (commandMissing && urlMissing) {
    return 'missing "command" (stdio) or "url" (http/sse) in config'
  }
  const inferredType = raw.type ?? (raw.command !== undefined ? 'stdio' : 'http')
  if (inferredType === 'stdio' && commandMissing) return 'missing "command" in config'
  if ((inferredType === 'http' || inferredType === 'sse') && urlMissing) return 'missing "url" in config'
  return zodError
}

function extractServerMap(raw: Record<string, unknown>): Record<string, unknown> {
  const wrapped = (raw as McpConfigFile).mcpServers
  if (wrapped && typeof wrapped === 'object' && !Array.isArray(wrapped)) {
    return wrapped as Record<string, unknown>
  }
  // 裸 map：过滤掉已知的顶层保留键
  const reserved = new Set(['mcpServers', '$schema'])
  const map: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!reserved.has(key) && value && typeof value === 'object') map[key] = value
  }
  return map
}

/** 项目作用域目录链：git worktree root → workspaceRoot（由远及近；近处后加载、覆盖力更强）。 */
function projectConfigDirs(workspaceRoot: string): string[] {
  const worktree = findWorktreeRoot(workspaceRoot)
  const chain: string[] = []
  let current = path.resolve(workspaceRoot)
  while (true) {
    chain.push(current)
    if (current === worktree) break
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return chain.reverse()
}

/**
 * 加载并合并指定作用域。默认仅项目作用域（保持旧 connectMcpServers 契约的
 * 测试密闭性）；生产接线显式传 ['project','user']。合并顺序（后者覆盖前者）：
 * user/.agents → user/.nexus → 项目链由远及近每级 .agents → .nexus
 * （即：项目覆盖用户、同级 .nexus 覆盖 .agents、近处目录覆盖祖先——对齐上游语义）。
 */
export function loadMcpConfig(workspaceRoot: string, scopes: McpConfigScope[] = ['project']): McpConfigLoadResult {
  const wanted = new Set(scopes)
  const files: Array<{ file: string; scope: McpConfigScope }> = []
  if (wanted.has('user')) {
    files.push({ file: path.join(os.homedir(), '.agents', 'mcp.json'), scope: 'user' })
    files.push({ file: path.join(os.homedir(), '.nexus', 'mcp.json'), scope: 'user' })
  }
  if (wanted.has('project')) {
    for (const dir of projectConfigDirs(workspaceRoot)) {
      files.push({ file: path.join(dir, '.agents', 'mcp.json'), scope: 'project' })
      files.push({ file: path.join(dir, '.nexus', 'mcp.json'), scope: 'project' })
    }
  }

  const diagnostics: McpConfigDiagnostic[] = []
  const invalid: McpInvalidServer[] = []
  const merged = new Map<string, { name: string; scope: McpConfigScope; config: McpResolvedServer }>()

  for (const { file, scope } of files) {
    let raw: Record<string, unknown> | undefined
    try {
      raw = readConfigFile(file)
    } catch (err: any) {
      diagnostics.push({ file, error: String(err?.message ?? err) })
      continue
    }
    if (!raw) continue
    for (const [name, value] of Object.entries(extractServerMap(raw))) {
      const parsed = normalizingSchema.safeParse(value)
      if (!parsed.success) {
        const zodError = parsed.error.issues
          .map((i) => `${i.path.join('.') || '(root)'} ${i.message}`)
          .join('; ')
        const error = describeInvalidServer(value, zodError)
        diagnostics.push({ file, error: `server "${name}": ${error}` })
        invalid.push({ name, file, error })
        continue
      }
      merged.set(name, { name, scope, config: parsed.data })
    }
  }

  return { servers: [...merged.values()], invalid, diagnostics }
}

/** 供设置 UI / host RPC：校验单条 server 输入（含 type 推断与 enable 迁移）。 */
export function validateMcpServerInput(
  raw: unknown
): { ok: true; config: McpResolvedServer } | { ok: false; error: string } {
  const parsed = normalizingSchema.safeParse(raw)
  if (!parsed.success) {
    const zodError = parsed.error.issues
      .map((i) => `${i.path.join('.') || '(root)'} ${i.message}`)
      .join('; ')
    return { ok: false, error: describeInvalidServer(raw, zodError) }
  }
  return { ok: true, config: parsed.data }
}

export function mcpConfigPaths(workspaceRoot: string): { project: string; projectCompat: string; user: string; userCompat: string } {
  return {
    project: path.join(workspaceRoot, '.nexus', 'mcp.json'),
    projectCompat: path.join(workspaceRoot, '.agents', 'mcp.json'),
    user: path.join(os.homedir(), '.nexus', 'mcp.json'),
    userCompat: path.join(os.homedir(), '.agents', 'mcp.json'),
  }
}

/** 供设置 UI 使用：按 scope 读写单个 server 定义。 */
export function saveMcpServer(
  workspaceRoot: string,
  scope: McpConfigScope,
  name: string,
  config: McpResolvedServer
): void {
  const paths = mcpConfigPaths(workspaceRoot)
  const file = scope === 'project' ? paths.project : paths.user
  let raw: Record<string, unknown> = {}
  try {
    if (fs.existsSync(file)) raw = JSON.parse(fs.readFileSync(file, 'utf-8')) ?? {}
  } catch {
    raw = {}
  }
  const servers: Record<string, unknown> =
    raw.mcpServers && typeof raw.mcpServers === 'object' && !Array.isArray(raw.mcpServers)
      ? { ...(raw.mcpServers as Record<string, unknown>) }
      : {}
  servers[name] = config
  raw.mcpServers = servers
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(raw, null, 2) + '\n', 'utf-8')
}

export function removeMcpServer(workspaceRoot: string, scope: McpConfigScope, name: string): void {
  const paths = mcpConfigPaths(workspaceRoot)
  const file = scope === 'project' ? paths.project : paths.user
  if (!fs.existsSync(file)) return
  let raw: Record<string, unknown>
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf-8')) ?? {}
  } catch {
    return
  }
  if (raw.mcpServers && typeof raw.mcpServers === 'object') {
    const servers = { ...(raw.mcpServers as Record<string, unknown>) }
    delete servers[name]
    raw.mcpServers = servers
    fs.writeFileSync(file, JSON.stringify(raw, null, 2) + '\n', 'utf-8')
  }
}
