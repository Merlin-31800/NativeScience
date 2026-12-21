import * as path from 'path'
import type { McpResolvedServer } from './config'
import { registerRuntimeProcess, terminateProcessTree } from '../runtime/ProcessSupervisor'

/**
 * R7 MCP 连接层（对齐 zcode NodeMcpAdapter 核心语义，单进程精简版）：
 * - 三传输：stdio / Streamable HTTP / SSE（legacy），headers 透传
 * - 默认 30s 超时（连接/listTools/callTool 各自 deadline，可被 server timeoutMs 覆盖）
 * - 断线 → disconnected 状态 + 工具注销；调用报 "Not connected" 时惰性重连一次并重试一次
 * - notifications/tools/list_changed → 标 stale + revision 计数，供 turn 开始时刷新
 * - stdio env 白名单净化（不再转发全量 process.env，修第三方 server 凭据泄漏面）
 */

export const DEFAULT_MCP_TIMEOUT_MS = 30_000

/**
 * stdio server 继承的环境变量。注意：上游参考实现采用"继承全部 + denylist 剔除自身
 * 运行时变量"的方式；nexus 刻意采用更严格的 allowlist——宿主进程中常存有 LLM
 * provider 的 API key 等凭据（如 DEEPSEEK_API_KEY），不应默认透传给第三方 server。
 * 常见的进程启动/网络代理/CA 证书变量在此放行，降低兼容性问题。
 */
const ENV_ALLOWLIST = new Set([
  'PATH', 'PATHEXT', 'SystemRoot', 'windir', 'SystemDrive', 'ComSpec',
  'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
  'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'ProgramFiles', 'ProgramFiles(x86)', 'CommonProgramFiles', 'CommonProgramFiles(x86)',
  'LANG', 'LC_ALL', 'TZ', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS',
  'USERNAME', 'USERDOMAIN', 'NODE_ENV',
  // 网络代理与 CA 证书（企业环境第三方 server 常见依赖）
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY',
  'http_proxy', 'https_proxy', 'no_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'SSL_CERT_DIR_WIN32', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE',
])

/** 继承白名单环境变量 + server 自带 env 覆盖；运行时 bin 目录仅在 PATH 缺失时前置。 */
export function buildStdioEnv(extra?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    // Windows exposes the PATH entry as `Path` in Bun/Node, while POSIX
    // uses `PATH`.  Treat the allowlist case-insensitively for this variable
    // so stdio children retain the host executable search path.
    if ((ENV_ALLOWLIST.has(key) || key.toUpperCase() === 'PATH') && typeof value === 'string') env[key] = value
  }
  const binDir = path.dirname(process.execPath)
  const inheritedPathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH')
  const inheritedPath = inheritedPathKey ? env[inheritedPathKey] : undefined
  if (!inheritedPath || !inheritedPath.split(path.delimiter).includes(binDir)) {
    env.PATH = binDir + path.delimiter + (inheritedPath ?? '')
  } else if (!env.PATH) {
    // Windows commonly exposes the key as `Path`; tests and POSIX child
    // launchers still expect the canonical spelling to be present.
    env.PATH = inheritedPath
  }
  return { ...env, ...(extra ?? {}) }
}

export async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`MCP ${label} timed out after ${ms}ms`)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export interface McpListedTool {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
  annotations?: {
    readOnlyHint?: boolean
    destructiveHint?: boolean
    idempotentHint?: boolean
    openWorldHint?: boolean
  }
  title?: string
}

export type McpConnectionStatus = 'connecting' | 'connected' | 'disconnected' | 'failed' | 'disabled'

export interface McpConnectionEvents {
  /** 传输意外断开（非主动 close） */
  onUnexpectedClose?: (conn: McpServerConnection) => void
  /** tools/list_changed 通知到达 */
  onToolsChanged?: (conn: McpServerConnection) => void
  onStatusChange?: (conn: McpServerConnection) => void
}

export class McpServerConnection {
  public status: McpConnectionStatus = 'connecting'
  public error: string | undefined
  public toolsStale = false
  /** 每次 tools/list_changed 递增；管理器据此决定是否在 turn 开始时刷新。 */
  public revision = 0
  /** 单调递增的连接代际，防止旧连接的异步回调污染新连接状态。 */
  public generation = 0

  private client: any | undefined
  private activeTransport: any | undefined
  private unregisterProcess: (() => void) | undefined
  private closed = false
  private closing: Promise<void> | undefined

  constructor(
    public readonly name: string,
    public readonly config: McpResolvedServer,
    private readonly events: McpConnectionEvents = {}
  ) {}

  private get timeoutMs(): number {
    return this.config.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS
  }

  private setStatus(status: McpConnectionStatus, error?: string): void {
    this.status = status
    this.error = error
    this.events.onStatusChange?.(this)
  }

  private async createTransport(): Promise<any> {
    if (this.config.type === 'stdio') {
      const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js')
      return new StdioClientTransport({
        command: this.config.command,
        args: this.config.args ?? [],
        cwd: this.config.cwd,
        env: buildStdioEnv(this.config.env),
      })
    }
    if (this.config.type === 'sse') {
      const { SSEClientTransport } = await import('@modelcontextprotocol/sdk/client/sse.js')
      return new SSEClientTransport(new URL(this.config.url), {
        requestInit: { headers: this.config.headers ?? {} },
      })
    }
    const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js')
    return new StreamableHTTPClientTransport(new URL(this.config.url), {
      requestInit: { headers: this.config.headers ?? {} },
    })
  }

  /**
   * 建立连接并完成 initialize + listTools。
   * stdio 的 PID 在 transport.start 内注册（先于 initialize），保证 stalled
   * server 也能被进程监管器拥有并随 teardown 终止（1:1 R6 语义）。
   */
  async connect(): Promise<McpListedTool[]> {
    this.closed = false
    this.setStatus('connecting')
    const gen = ++this.generation
    let transport: any
    let cleanupTransport: (() => Promise<void>) | undefined
    try {
      const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
      transport = await this.createTransport()
      this.activeTransport = transport
      const client = new Client({ name: 'nexus-agent', version: '0.1.0' })
      this.client = client

      let processRegistered = false
      if (this.config.type === 'stdio') {
        const startTransport = transport.start.bind(transport)
        transport.start = async () => {
          await startTransport()
          if (this.closed) {
            await transport.close()
            throw new Error('MCP connection closed while starting')
          }
          if (transport.pid) {
            this.unregisterProcess = registerRuntimeProcess(transport.pid, { kind: 'mcp', serverName: this.name }, async () => {
              const pid = transport.pid
              if (pid) await terminateProcessTree(pid).catch(() => undefined)
            })
            processRegistered = true
          }
          const previousClose = transport.onclose
          transport.onclose = () => {
            this.unregisterProcess?.()
            this.unregisterProcess = undefined
            previousClose?.()
          }
        }
      }

      cleanupTransport = async () => {
        try {
          if (this.config.type === 'stdio' && transport.pid) {
            await terminateProcessTree(transport.pid).catch(() => undefined)
          }
          await client.close().catch(() => undefined)
        } finally {
          if (processRegistered) this.unregisterProcess?.()
          this.unregisterProcess = undefined
        }
      }

      transport.onerror = (err: Error) => {
        if (this.closed || this.generation !== gen) return
        // 连接建立阶段的错误走 connect() 的 catch；这里只记录运行期异步错误。
        this.error = String(err?.message ?? err)
      }
      const previousOnClose = transport.onclose
      transport.onclose = () => {
        previousOnClose?.()
        if (this.closed || this.generation !== gen) return
        this.setStatus('disconnected', 'connection closed unexpectedly')
        this.events.onUnexpectedClose?.(this)
      }

      await withTimeout(client.connect(transport), this.timeoutMs, `connect(${this.name})`)
      if (this.closed) {
        await cleanupTransport()
        throw new Error('MCP connection closed while starting')
      }

      const { ToolListChangedNotificationSchema } = await import('@modelcontextprotocol/sdk/types.js')
      client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
        if (this.closed || this.generation !== gen) return
        this.toolsStale = true
        this.revision++
        this.events.onToolsChanged?.(this)
      })

      const { tools } = await withTimeout(client.listTools(), this.timeoutMs, `listTools(${this.name})`)
      this.toolsStale = false
      this.setStatus('connected')
      return tools as McpListedTool[]
    } catch (err: any) {
      await cleanupTransport?.().catch(() => undefined)
      if (this.generation === gen) {
        this.client = undefined
        this.setStatus('failed', String(err?.message ?? err))
      }
      throw err
    }
  }

  /** 是否有可用客户端（供惰性重连判断）。 */
  get connected(): boolean {
    return !this.closed && this.status === 'connected' && !!this.client
  }

  async callTool(toolName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const rawCall = () =>
      this.client!.callTool({ name: toolName, arguments: args }, undefined, {
        timeout: this.timeoutMs,
        resetTimeoutOnProgress: true,
        signal,
      })

    if (!this.connected) await this.reconnect()

    try {
      return await rawCall()
    } catch (err: any) {
      // 惰性重连（对齐 zcode reconnectForCall）：仅在 "Not connected" 类错误上重试一次。
      const message = String(err?.message ?? err)
      if (/not connected/i.test(message)) {
        await this.reconnect()
        return await rawCall()
      }
      throw err
    }
  }

  /** 重新 listTools（tools/list_changed 后的轻量刷新，不重建连接）。 */
  async refreshTools(): Promise<McpListedTool[]> {
    if (!this.connected) throw new Error(`MCP server "${this.name}" is not connected`)
    const { tools } = (await withTimeout(this.client.listTools(), this.timeoutMs, `listTools(${this.name})`)) as {
      tools: McpListedTool[]
    }
    this.toolsStale = false
    return tools
  }

  /** 重连：关闭旧客户端（若有）后重新 connect + listTools。 */
  async reconnect(): Promise<McpListedTool[]> {
    if (this.closed) throw new Error(`MCP server "${this.name}" is closed`)
    await this.closeClientOnly().catch(() => undefined)
    return this.connect()
  }

  private async closeClientOnly(): Promise<void> {
    const client = this.client
    const transport = this.activeTransport
    this.client = undefined
    this.activeTransport = undefined
    if (this.config.type === 'stdio') {
      // 显式进程树终止（1:1 R6 语义）：SDK 的单点 kill 在 Windows 上不保证及时
      if (transport?.pid) await terminateProcessTree(transport.pid).catch(() => undefined)
    }
    if (client) {
      try {
        await client.close()
      } catch {
        /* already closed */
      }
    }
    this.unregisterProcess?.()
    this.unregisterProcess = undefined
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    if (!this.closing) this.closing = this.closeClientOnly()
    await this.closing
    this.setStatus('disconnected')
  }
}
