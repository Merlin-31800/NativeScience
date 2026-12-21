import { ToolRegistry } from '../tools/ToolRegistry'
import { loadMcpConfig, type McpConfigDiagnostic, type McpConfigScope, type McpResolvedServer } from './config'
import { McpServerConnection, type McpConnectionStatus, type McpListedTool } from './connection'
import { toMcpToolName, wrapMcpTool } from './register'
/**
 * R7 MCP 管理器（对齐 zcode McpPort + registerMcpTools + refreshMcpToolsIfChanged，单进程版）：
 * - connectAll：多作用域配置 → 逐 server 连接（失败隔离）→ 工具注册
 * - refreshIfChanged：tools/list_changed 后在 turn 开始时按签名 diff 重注册
 * - 断线即注销该 server 的全部工具（不留僵尸工具）
 * - getStatuses：供 /mcp 命令与设置 UI 展示
 */

export interface McpConnectionSummary {
  connected: string[]
  skipped: string[]
  failed: Array<{ name: string; error: string }>
  tools: string[]
  close(): Promise<void>
}

export interface McpServerStatusEntry {
  name: string
  scope: McpConfigScope
  type: McpResolvedServer['type']
  status: McpConnectionStatus
  toolCount: number
  error?: string
}

export interface McpManagerOptions {
  onStatusChange?: (statuses: McpServerStatusEntry[]) => void
  /** plan 模式放行集合（由调用方创建并交给 PermissionEngine；注入非破坏性 MCP 工具名）。 */
  dynamicPlanAllowedTools?: Set<string>
  /** 参与加载的配置作用域（默认仅 project，保持独立入口的测试密闭性；生产接线传 ['project','user']）。 */
  scopes?: McpConfigScope[]
}

export class McpManager {
  private connections = new Map<string, McpServerConnection>()
  private scopes = new Map<string, McpConfigScope>()
  private configs = new Map<string, McpResolvedServer>()
  private registeredToolNames = new Map<string, string[]>()
  private toolSignatures = new Map<string, string>()
  private diagnostics: McpConfigDiagnostic[] = []
  private lastRevisionSnapshot = new Map<string, number>()
  private closed = false

  constructor(
    public readonly workspaceRoot: string,
    private readonly registry: ToolRegistry,
    private readonly options: McpManagerOptions = {}
  ) {}

  getDiagnostics(): McpConfigDiagnostic[] {
    return [...this.diagnostics]
  }

  getStatuses(): McpServerStatusEntry[] {
    const entries: McpServerStatusEntry[] = []
    for (const [name, config] of this.configs) {
      const conn = this.connections.get(name)
      entries.push({
        name,
        scope: this.scopes.get(name) ?? 'project',
        type: config.type,
        status: config.enabled === false ? 'disabled' : (conn?.status ?? 'disconnected'),
        toolCount: this.registeredToolNames.get(name)?.length ?? 0,
        error: conn?.error,
      })
    }
    return entries
  }

  private emitStatuses(): void {
    this.options.onStatusChange?.(this.getStatuses())
  }

  private toolSignature(tools: McpListedTool[]): string {
    return tools
      .map((t) => `${t.name}\u0001${t.description ?? ''}`)
      .sort()
      .join('\u0002')
  }

  private registerTools(serverName: string, config: McpResolvedServer, tools: McpListedTool[]): string[] {
    this.unregisterTools(serverName)
    const names: string[] = []
    for (const t of tools) {
      const wrapped = wrapMcpTool(serverName, t, (toolName, args, signal) => {
        const conn = this.connections.get(serverName)
        if (!conn) throw new Error(`MCP server "${serverName}" is not connected`)
        return conn.callTool(toolName, args, signal)
      }, { alwaysLoad: config.alwaysLoad === true })
      this.registry.registerTool(wrapped)
      names.push(wrapped.name)
      // plan 放行基准对齐上游：非破坏性（readOnlyHint 或无 destructiveHint）放行
      if (!wrapped.isDestructive?.()) this.options.dynamicPlanAllowedTools?.add(wrapped.name)
    }
    this.registeredToolNames.set(serverName, names)
    this.toolSignatures.set(serverName, this.toolSignature(tools))
    return names
  }

  private unregisterTools(serverName: string): void {
    const names = this.registeredToolNames.get(serverName) ?? []
    for (const name of names) {
      this.registry.unregisterTool(name)
      this.options.dynamicPlanAllowedTools?.delete(name)
    }
    this.registeredToolNames.delete(serverName)
    this.toolSignatures.delete(serverName)
  }

  /** 连接全部已配置 server 并注册工具（失败隔离，逐 server 上报）。 */
  async connectAll(): Promise<McpConnectionSummary> {
    this.closed = false
    const { servers, invalid, diagnostics } = loadMcpConfig(this.workspaceRoot, this.options.scopes)
    this.diagnostics = diagnostics

    const owned = new Set<Promise<void>>()
    const result: McpConnectionSummary = {
      connected: [],
      skipped: [],
      failed: invalid.map((s) => ({ name: s.name, error: `invalid config in ${s.file}: ${s.error}` })),
      tools: [],
      close: async () => {
        this.closed = true
        await Promise.allSettled([...owned])
        await this.close()
      },
    }

    for (const { name, scope, config } of servers) {
      if (this.closed) break
      this.scopes.set(name, scope)
      this.configs.set(name, config)

      const qualifiedPrefix = `mcp__${name}__`
      if (this.registry.getAllTools({ stableSort: false }).some((t) => t.name.startsWith(qualifiedPrefix))) {
        result.skipped.push(name)
        continue
      }
      if (config.enabled === false) {
        this.emitStatuses()
        continue
      }

      const conn = new McpServerConnection(name, config, {
        onUnexpectedClose: (c) => {
          // 设计取舍（与上游不同）：上游断线保留 descriptor（设置页不闪空），nexus
          // 选择注销全部工具——绝不留"调用才失败"的僵尸注册；重连后按新列表恢复。
          this.unregisterTools(c.name)
          this.emitStatuses()
        },
        onToolsChanged: (c) => {
          void c // 刷新延迟到 turn 开始（refreshIfChanged），避免 mid-turn 工具集抖动
        },
        onStatusChange: () => this.emitStatuses(),
      })
      this.connections.set(name, conn)

      const connecting = (async () => {
        try {
          const tools = await conn.connect()
          if (this.closed) {
            await conn.close()
            return
          }
          const names = this.registerTools(name, config, tools)
          result.tools.push(...names)
          result.connected.push(name)
        } catch (err: any) {
          await conn.close().catch(() => undefined)
          result.failed.push({ name, error: String(err?.message ?? err) })
        } finally {
          this.emitStatuses()
        }
      })()
      owned.add(connecting.then(() => undefined, () => undefined))
      await connecting
    }
    this.emitStatuses()
    return result
  }

  /**
   * turn 开始时调用：对收到 tools/list_changed（revision 变化）的 server
   * 重新 listTools，签名 diff 后重注册（对齐 zcode refreshMcpToolsIfChanged）。
   */
  async refreshIfChanged(): Promise<void> {
    if (this.closed) return
    for (const [name, conn] of this.connections) {
      if (this.closed) return
      if (conn.status !== 'connected') continue
      const last = this.lastRevisionSnapshot.get(name) ?? 0
      if (conn.revision === last && !conn.toolsStale) continue
      try {
        const tools = await conn.refreshTools()
        const signature = this.toolSignature(tools)
        if (signature !== this.toolSignatures.get(name)) {
          const config = this.configs.get(name)
          if (config) this.registerTools(name, config, tools)
        }
        this.lastRevisionSnapshot.set(name, conn.revision)
      } catch (err: any) {
        this.unregisterTools(name)
        conn.status = 'failed'
        conn.error = String(err?.message ?? err)
        this.emitStatuses()
      }
    }
  }

  /** 重连指定 server（/mcp connect 与设置 UI 用）。 */
  async reconnectServer(name: string): Promise<McpServerStatusEntry | undefined> {
    const config = this.configs.get(name)
    if (!config) return undefined
    let conn = this.connections.get(name)
    if (!conn) {
      conn = new McpServerConnection(name, config, {
        onUnexpectedClose: (c) => {
          this.unregisterTools(c.name)
          this.emitStatuses()
        },
        onStatusChange: () => this.emitStatuses(),
      })
      this.connections.set(name, conn)
    }
    const tools = await conn.reconnect()
    this.registerTools(name, config, tools)
    this.lastRevisionSnapshot.set(name, conn.revision)
    this.emitStatuses()
    return this.getStatuses().find((s) => s.name === name)
  }

  /** 断开指定 server 并注销其工具（/mcp disconnect 与设置 UI 用）。 */
  async disconnectServer(name: string): Promise<void> {
    const conn = this.connections.get(name)
    if (!conn) return
    await conn.close()
    this.unregisterTools(name)
    this.emitStatuses()
  }

  /**
   * 配置变更后热应用（设置 UI 保存/删除/开关后调用）：重读配置 → 断开旧连接 →
   * 按新配置重连（或禁用/移除）。返回最终态。
   */
  async reloadServer(name: string): Promise<'connected' | 'disabled' | 'removed' | 'failed'> {
    const { servers } = loadMcpConfig(this.workspaceRoot, this.options.scopes)
    const entry = servers.find((s) => s.name === name)
    if (!entry) {
      await this.disconnectServer(name)
      const conn = this.connections.get(name)
      if (conn) {
        await conn.close()
        this.connections.delete(name)
      }
      this.configs.delete(name)
      this.scopes.delete(name)
      this.emitStatuses()
      return 'removed'
    }
    this.configs.set(name, entry.config)
    this.scopes.set(name, entry.scope)
    if (entry.config.enabled === false) {
      await this.disconnectServer(name)
      this.emitStatuses()
      return 'disabled'
    }
    try {
      await this.reconnectServer(name)
      return 'connected'
    } catch {
      return 'failed'
    }
  }

  async close(): Promise<void> {
    this.closed = true
    await Promise.allSettled([...this.connections.values()].map((c) => c.close()))
    for (const name of [...this.registeredToolNames.keys()]) {
      this.unregisterTools(name)
    }
    this.connections.clear()
    this.emitStatuses()
  }
}

// ---------------------------------------------------------------------------
// 按_registry 的管理器注册表：保持旧 connectMcpServers/closeMcpConnections 契约
// ---------------------------------------------------------------------------

const managers = new Map<ToolRegistry, McpManager>()
const closingRegistries = new WeakSet<ToolRegistry>()

export function getMcpManager(registry: ToolRegistry): McpManager | undefined {
  return managers.get(registry)
}

export function ensureMcpManager(
  registry: ToolRegistry,
  workspaceRoot: string,
  options?: McpManagerOptions
): McpManager {
  const existing = managers.get(registry)
  if (existing && existing.workspaceRoot === workspaceRoot) {
    return existing
  }
  if (existing) {
    managers.delete(registry)
    void existing.close().catch(() => undefined)
  }
  const manager = new McpManager(workspaceRoot, registry, options)
  managers.set(registry, manager)
  return manager
}

export async function closeMcpConnections(registry?: ToolRegistry): Promise<void> {
  const owners = registry ? [registry] : [...managers.keys()]
  for (const owner of owners) closingRegistries.add(owner)
  await Promise.all(
    owners.map(async (owner) => {
      const manager = managers.get(owner)
      managers.delete(owner)
      if (manager) await manager.close()
    })
  )
}

/** 兼容旧入口：连接全部 MCP server（等价于 ensureMcpManager + connectAll）。 */
export async function connectMcpServers(
  workspaceRoot: string,
  registry: ToolRegistry,
  options?: McpManagerOptions
): Promise<McpConnectionSummary> {
  closingRegistries.delete(registry)
  const manager = ensureMcpManager(registry, workspaceRoot, options)
  return manager.connectAll()
}

export { loadMcpConfig, saveMcpServer, removeMcpServer, mcpConfigPaths, validateMcpServerInput } from './config'
export type { McpResolvedServer, McpConfigScope, McpConfigDiagnostic, McpConfigLoadResult, McpInvalidServer } from './config'
export { McpServerConnection, buildStdioEnv, withTimeout, DEFAULT_MCP_TIMEOUT_MS } from './connection'
export type { McpListedTool, McpConnectionStatus } from './connection'
export { wrapMcpTool, toMcpToolName, sanitizeMcpNamePart, describeMcpContentItem } from './register'
