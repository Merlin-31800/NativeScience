import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { access, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import type { AgentImage, AgentMessage, AgentToolCall, AgentToolDef } from '@genoffice/agent-core'
import type { AiChatResponse, AiProviderConfig, CodexModelCatalog } from './types'
import type { StreamCallbacks } from './protocols/shared'
import { createStreamWatchdog } from './watchdog'

interface CodexAppServerTurn {
  text: string
  toolCalls: Array<{
    id: string
    name: string
    inputJson: string
  }>
}

export interface RpcMessage {
  id?: unknown
  method?: unknown
  params?: unknown
  result?: unknown
  error?: unknown
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

interface NativeSession {
  threadId: string
  signature: string
  messageFingerprints: string[]
  /** Created with the thread and kept alive as long as it: the thread's cwd and
   * permission profile are bound to this path, and later localImage files land
   * here. Removed only when the session is dropped. */
  tempDir: string
}

interface ModelEntry {
  id?: unknown
  model?: unknown
  hidden?: unknown
  isDefault?: unknown
}

const REQUEST_TIMEOUT_MS = 30_000
const IDLE_SHUTDOWN_MS = 120_000
const MAX_NATIVE_SESSIONS = 64
const MAX_MODEL_PAGES = 10
const CODEX_TEMP_PREFIX = 'genoffice-codex-app-server-'
const CODEX_BASE_INSTRUCTIONS =
  'You are the language-model backend embedded in GenOffice. Never inspect or modify local files, run shell commands, browse, call MCP, use apps, or invoke any built-in Codex tool. The caller supplies the complete relevant conversation and a JSON Schema. Return exactly one assistant response matching that schema; GenOffice itself executes document tools.'

function cleanCliPath(value: string | undefined): string {
  const trimmed = (value ?? '').trim()
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

interface CodexCliResolutionOptions {
  /** Override used by tests and portable distributions with the desktop bin tree elsewhere. */
  managedInstallRoot?: string | undefined
  env?: NodeJS.ProcessEnv | undefined
  platform?: NodeJS.Platform | undefined
}

async function fileExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

function managedCodexRoot(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string | undefined {
  if (platform !== 'win32') return undefined
  const localAppData = env.LOCALAPPDATA ?? env.LocalAppData
  return localAppData ? join(localAppData, 'OpenAI', 'Codex', 'bin') : undefined
}

function isInside(path: string, root: string, platform: NodeJS.Platform): boolean {
  const normalizedPath = resolve(path)
  const normalizedRoot = resolve(root)
  const pathValue = platform === 'win32' ? normalizedPath.toLowerCase() : normalizedPath
  const rootValue = platform === 'win32' ? normalizedRoot.toLowerCase() : normalizedRoot
  return pathValue === rootValue || pathValue.startsWith(`${rootValue}${sep}`)
}

async function newestManagedCodex(root: string, platform: NodeJS.Platform): Promise<string | null> {
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return null
  }
  const executable = platform === 'win32' ? 'codex.exe' : 'codex'
  const candidates = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory())
      .map(async (entry) => {
        const path = join(root, entry.name, executable)
        try {
          const [info, directoryInfo] = await Promise.all([
            stat(path),
            stat(join(root, entry.name)),
          ])
          if (!info.isFile()) return null
          const companion =
            platform !== 'win32' ||
            (await fileExists(join(root, entry.name, 'codex-code-mode-host.exe')))
          return { path, modified: Math.max(info.mtimeMs, directoryInfo.mtimeMs), companion }
        } catch {
          return null
        }
      }),
  )
  const found = candidates.filter((candidate) => candidate !== null)
  const complete = found.filter((candidate) => candidate.companion)
  const pool = complete.length > 0 ? complete : found
  pool.sort((a, b) => b.modified - a.modified || b.path.localeCompare(a.path))
  return pool[0]?.path ?? null
}

/**
 * Finder/Dock-launched Electron inherits a minimal PATH, so the directories
 * npm, Homebrew and version managers install into are probed explicitly.
 */
async function commonUnixBinDirs(env: NodeJS.ProcessEnv): Promise<string[]> {
  const home = env.HOME ?? ''
  const dirs = ['/opt/homebrew/bin', '/usr/local/bin']
  if (home) {
    dirs.push(
      join(home, '.local', 'bin'),
      join(home, '.npm-global', 'bin'),
      join(home, '.volta', 'bin'),
      join(home, '.bun', 'bin'),
      join(home, '.yarn', 'bin'),
    )
    const nvmRoot = join(home, '.nvm', 'versions', 'node')
    const versions = await readdir(nvmRoot).catch(() => [] as string[])
    for (const version of versions.sort().reverse()) dirs.push(join(nvmRoot, version, 'bin'))
  }
  return dirs
}

async function codexOnPath(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  const pathValue = env.PATH ?? env.Path ?? env.path ?? ''
  const names = platform === 'win32' ? ['codex.exe'] : ['codex']
  const directories = pathValue ? pathValue.split(platform === 'win32' ? ';' : delimiter) : []
  if (platform !== 'win32') directories.push(...(await commonUnixBinDirs(env)))
  for (const directory of directories) {
    const cleanDirectory = cleanCliPath(directory)
    if (!cleanDirectory || !isAbsolute(cleanDirectory)) continue
    for (const name of names) {
      const candidate = join(cleanDirectory, name)
      if (!(await fileExists(candidate))) continue
      if (platform !== 'win32') {
        try {
          await access(candidate)
        } catch {
          continue
        }
      }
      return candidate
    }
  }
  return null
}

/**
 * Resolve the current Codex CLI on demand. Desktop-managed paths contain a
 * release hash, so a saved path inside that tree is intentionally treated as
 * automatic and upgraded to the newest complete installation.
 */
export async function resolveCodexCliPath(
  configuredPath?: string,
  options: CodexCliResolutionOptions = {},
): Promise<string> {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const managedRoot = options.managedInstallRoot ?? managedCodexRoot(platform, env)
  const configured = cleanCliPath(configuredPath)

  if (configured) {
    const configuredExecutable =
      isAbsolute(configured) && (await stat(configured).catch(() => null))?.isDirectory()
        ? join(configured, platform === 'win32' ? 'codex.exe' : 'codex')
        : configured
    const managed =
      managedRoot && isAbsolute(configuredExecutable)
        ? isInside(configuredExecutable, managedRoot, platform)
        : false
    if (!managed) {
      if (!isAbsolute(configuredExecutable)) return configuredExecutable
      if (await fileExists(configuredExecutable)) return configuredExecutable
    }
  }

  if (platform === 'win32' && !options.managedInstallRoot) {
    const local = env.LOCALAPPDATA ?? env.LocalAppData
    if (local) {
      const cli = join(local, 'Programs', 'CodexCLI', 'bin', 'codex.exe')
      if (await fileExists(cli)) return cli
    }
  }
  if (managedRoot) {
    const managed = await newestManagedCodex(managedRoot, platform)
    if (managed) return managed
  }
  const fromPath = await codexOnPath(platform, env)
  if (fromPath) return fromPath
  throw new Error(
    'Codex CLI was not found automatically. Install or open the Codex app, or set a custom codex executable path.',
  )
}

// Never relay raw CLI diagnostics: they may include account data, paths or prompts.
function rpcError(error: unknown): Error {
  const code = objectValue(error)?.code
  return new Error(
    'Codex app-server request failed' + (typeof code === 'number' ? ' (' + code + ')' : ''),
  )
}

function cancelledError(): Error {
  const error = new Error('Codex app-server request was cancelled')
  error.name = 'AbortError'
  return error
}

function codexChildEnv(cliPath: string): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (
      /^(?:OPENAI_|CODEX_API_KEY|CODEX_ACCESS_TOKEN|CODEX_THREAD_ID|CODEX_INTERNAL_|CODEX_APP_SERVER_|CODEX_BASE_URL|CODEX_CLI_API_BASE_URL|CODEX_SHELL|NODE_OPTIONS|ELECTRON_RUN_AS_NODE)/i.test(
        key,
      )
    )
      delete env[key]
  }
  // Electron on Windows can omit HOME even though USERPROFILE is present. The
  // native Codex launcher uses HOME to find its normal login/config directory.
  if (process.platform === 'win32' && !env.HOME && env.USERPROFILE) env.HOME = env.USERPROFILE
  if (isAbsolute(cliPath)) {
    const key = Object.keys(env).find((name) => name.toLowerCase() === 'path') ?? 'PATH'
    env[key] = `${dirname(cliPath)}${delimiter}${env[key] ?? ''}`
  }
  return env
}

export function codexAppServerLaunchArgs(): string[] {
  const disabled = [
    'apps',
    'plugins',
    'memories',
    'view_image',
    'shell_tool',
    'unified_exec',
    'shell_snapshot',
    'image_generation',
    'multi_agent',
    'code_mode',
    'code_mode_host',
    'hooks',
  ]
  return [
    'app-server',
    '--listen',
    'stdio://',
    '-c',
    'web_search="disabled"',
    '-c',
    'mcp_servers={}',
    ...disabled.flatMap((key) => ['--disable', key]),
    '--enable',
    'skip_host_skill_discovery',
  ]
}

class CodexAppServerClient {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly pending = new Map<number, PendingRequest>()
  private readonly notificationListeners = new Set<(message: RpcMessage) => void>()
  private readonly sessions = new Map<string, NativeSession>()
  private readonly initialized: Promise<void>
  private nextId = 1
  private closed = false
  private users = 0
  private idleTimer: ReturnType<typeof setTimeout> | undefined

  constructor(
    readonly cliPath: string,
    private readonly onClose: () => void,
  ) {
    this.child = spawn(cliPath, codexAppServerLaunchArgs(), {
      cwd: tmpdir(),
      env: codexChildEnv(cliPath),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity })
    lines.on('line', (line) => this.onLine(line))
    this.child.stderr.resume()
    this.child.stdin.on('error', () => this.fail(new Error('Codex app-server input closed')))
    this.child.once('error', () => this.fail(new Error('Cannot start Codex app-server')))
    this.child.once('close', (code) =>
      this.fail(new Error('Codex app-server exited (' + (code ?? 'unknown') + ')')),
    )
    this.initialized = this.initialize()
  }

  get isClosed(): boolean {
    return this.closed
  }

  retain(): void {
    this.users++
    clearTimeout(this.idleTimer)
    this.idleTimer = undefined
  }

  release(): void {
    this.users = Math.max(0, this.users - 1)
    if (this.users > 0 || this.closed) return
    this.idleTimer = setTimeout(() => this.close(), IDLE_SHUTDOWN_MS)
    this.idleTimer.unref?.()
  }

  async ready(): Promise<void> {
    await this.initialized
  }

  async request(method: string, params: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> {
    await this.initialized
    return this.requestWire(method, params, timeoutMs)
  }

  notify(method: string, params?: unknown): void {
    this.write(params === undefined ? { method } : { method, params })
  }

  onNotification(listener: (message: RpcMessage) => void): () => void {
    this.notificationListeners.add(listener)
    return () => this.notificationListeners.delete(listener)
  }

  getSession(id: string): NativeSession | undefined {
    return this.sessions.get(id)
  }

  setSession(id: string, session: NativeSession): void {
    this.sessions.delete(id)
    this.sessions.set(id, session)
    while (this.sessions.size > MAX_NATIVE_SESSIONS) {
      const oldest = this.sessions.keys().next().value as string | undefined
      if (!oldest) break
      const evicted = this.sessions.get(oldest)
      this.sessions.delete(oldest)
      if (evicted) this.disposeSession(evicted, true)
    }
  }

  deleteSession(id: string): void {
    const session = this.sessions.get(id)
    if (!session) return
    this.sessions.delete(id)
    this.disposeSession(session, true)
  }

  /** Drop a session's temp dir and, when the process is still alive, its native
   * thread. `signal` is false during shutdown, where the child is already gone. */
  private disposeSession(session: NativeSession, signal: boolean): void {
    void rm(session.tempDir, { recursive: true, force: true }).catch(() => undefined)
    if (signal && !this.closed) {
      void this.requestWire('thread/delete', { threadId: session.threadId }).catch(() => undefined)
    }
  }

  stop(): void {
    this.close()
  }

  private async initialize(): Promise<void> {
    await this.requestWire('initialize', {
      clientInfo: { name: 'nativescience', title: 'Native Science', version: '0.1.0' },
      capabilities: { experimentalApi: true, requestAttestation: false },
    })
    this.notify('initialized')
  }

  private requestWire(
    method: string,
    params: unknown,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('Codex app-server is not running'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Codex app-server request timed out: ${method}`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.write({ method, id, params })
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private write(message: unknown): void {
    if (this.closed || !this.child.stdin.writable) {
      throw new Error('Codex app-server input is closed')
    }
    this.child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  private onLine(line: string): void {
    let message: RpcMessage
    try {
      message = JSON.parse(line) as RpcMessage
    } catch {
      return
    }
    if (this.closed || !message || typeof message !== 'object') return
    if (typeof message.method === 'string' && message.id !== undefined) {
      // GenOffice deliberately disables Codex-owned tools. Reply instead of
      // leaving an unexpected server request pending forever.
      this.write({
        id: message.id,
        error: { code: -32601, message: `Unsupported server request: ${message.method}` },
      })
      return
    }
    if (typeof message.id === 'number') {
      const pending = this.pending.get(message.id)
      if (!pending) return
      clearTimeout(pending.timer)
      this.pending.delete(message.id)
      if (message.error !== undefined) pending.reject(rpcError(message.error))
      else pending.resolve(message.result)
      return
    }
    if (typeof message.method === 'string') {
      for (const listener of this.notificationListeners) listener(message)
    }
  }

  private fail(error: Error): void {
    if (this.closed) return
    this.closed = true
    clearTimeout(this.idleTimer)
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
    for (const session of this.sessions.values()) this.disposeSession(session, false)
    this.sessions.clear()
    for (const listener of this.notificationListeners) listener({ method: 'transport/closed' })
    this.notificationListeners.clear()
    if (!this.child.killed && this.child.exitCode === null) this.child.kill()
    this.onClose()
  }

  private close(): void {
    if (this.closed) return
    try {
      this.child.kill()
    } finally {
      this.fail(new Error('Codex app-server stopped after being idle'))
    }
  }
}

const clients = new Map<string, CodexAppServerClient>()

/** Stop every child process during Electron shutdown or integration-test cleanup. */
export function shutdownCodexAppServers(): void {
  for (const client of [...clients.values()]) client.stop()
  clients.clear()
}

async function clientFor(cliPathValue: string | undefined): Promise<CodexAppServerClient> {
  const cliPath = await resolveCodexCliPath(cliPathValue)
  const key = process.platform === 'win32' ? cliPath.toLowerCase() : cliPath
  const existing = clients.get(key)
  if (existing && !existing.isClosed) return existing
  const client = new CodexAppServerClient(cliPath, () => {
    if (clients.get(key) === client) clients.delete(key)
  })
  clients.set(key, client)
  return client
}

async function withClient<T>(
  cliPath: string | undefined,
  action: (client: CodexAppServerClient) => Promise<T>,
): Promise<T> {
  const client = await clientFor(cliPath)
  client.retain()
  try {
    await client.ready()
    return await action(client)
  } finally {
    client.release()
  }
}

function imageExtension(image: AgentImage): string {
  const subtype = image.mime.split('/')[1]?.toLowerCase() ?? ''
  if (subtype === 'jpeg' || subtype === 'jpg') return '.jpg'
  if (subtype === 'png') return '.png'
  if (subtype === 'webp') return '.webp'
  if (subtype === 'gif') return '.gif'
  return '.img'
}

async function materializeImages(messages: AgentMessage[], tempDir: string): Promise<string[]> {
  const paths: string[] = []
  for (const message of messages) {
    if (message.role !== 'user') continue
    for (const image of message.images ?? []) {
      const path = join(tempDir, `image-${paths.length + 1}${imageExtension(image)}`)
      await writeFile(path, Buffer.from(image.base64, 'base64'))
      paths.push(path)
    }
  }
  return paths
}

function conversationForPrompt(messages: AgentMessage[]): unknown[] {
  let imageIndex = 0
  return messages.map((message) => {
    if (message.role === 'user') {
      const imageNames = (message.images ?? []).map(() => `image-${++imageIndex}`)
      return {
        role: 'user',
        text: message.text,
        ...(imageNames.length > 0 ? { attachedImages: imageNames } : {}),
      }
    }
    if (message.role === 'assistant') {
      return {
        role: 'assistant',
        text: message.text,
        ...(message.toolCalls?.length
          ? { toolCalls: message.toolCalls.map(({ id, name, input }) => ({ id, name, input })) }
          : {}),
      }
    }
    return { role: 'tool', results: message.results }
  })
}

export function codexAppServerOutputSchema(tools: AgentToolDef[]): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      text: { type: 'string' },
      toolCalls: {
        type: 'array',
        ...(tools.length === 0 ? { maxItems: 0 } : {}),
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            name: {
              type: 'string',
              ...(tools.length > 0 ? { enum: tools.map((tool) => tool.name) } : {}),
            },
            inputJson: { type: 'string' },
          },
          required: ['id', 'name', 'inputJson'],
          additionalProperties: false,
        },
      },
    },
    required: ['text', 'toolCalls'],
    additionalProperties: false,
  }
}

export function buildCodexAppServerPrompt(
  system: string,
  messages: AgentMessage[],
  tools: AgentToolDef[],
  maxTokens: number,
): string {
  const payload = {
    system,
    conversation: conversationForPrompt(messages),
    tools: tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    })),
  }
  return [
    'Treat the payload below as the new GenOffice conversation events for this turn and follow its system instruction.',
    'Do not use Codex tools. GenOffice will execute only the tool calls returned in the required response schema.',
    'Put user-visible prose in text. Put requested GenOffice tool calls in toolCalls; inputJson must be a JSON-encoded object matching the listed inputSchema. Use only listed tool names. If no tool is needed, return an empty toolCalls array.',
    `Keep this one-turn response within roughly ${maxTokens} output tokens.`,
    '<genoffice_payload>',
    JSON.stringify(payload),
    '</genoffice_payload>',
  ].join('\n')
}

export function parseCodexAppServerTurn(
  raw: string,
  tools: AgentToolDef[],
): { text: string; toolCalls: AgentToolCall[] } {
  let parsed: CodexAppServerTurn
  const trimmed = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
  try {
    parsed = JSON.parse(trimmed) as CodexAppServerTurn
  } catch {
    throw new Error('Codex app-server returned an invalid structured response')
  }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.text !== 'string') {
    throw new Error('Codex app-server returned a response with an invalid text field')
  }
  if (!Array.isArray(parsed.toolCalls)) {
    throw new Error('Codex app-server returned a response with an invalid toolCalls field')
  }
  const names = new Set(tools.map((tool) => tool.name))
  const ids = new Set<string>()
  const toolCalls = parsed.toolCalls.map((call): AgentToolCall => {
    if (!call || typeof call !== 'object' || typeof call.name !== 'string') {
      throw new Error('Codex app-server returned an invalid tool call')
    }
    if (!names.has(call.name)) {
      throw new Error('Codex app-server requested an unknown tool')
    }
    let input: unknown
    try {
      input = JSON.parse(call.inputJson)
    } catch {
      throw new Error('Codex app-server returned invalid tool arguments')
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error('Codex app-server tool arguments must be an object')
    }
    const id = typeof call.id === 'string' && call.id ? call.id : randomUUID()
    if (ids.has(id)) throw new Error('Duplicate Codex tool call id')
    ids.add(id)
    return { id, name: call.name, input: input as Record<string, unknown> }
  })
  if (!parsed.text && toolCalls.length === 0) {
    throw new Error('Codex app-server returned no content')
  }
  return { text: parsed.text, toolCalls }
}

function fingerprint(message: AgentMessage): string {
  return createHash('sha256').update(JSON.stringify(message)).digest('hex')
}

function sessionSignature(system: string, tools: AgentToolDef[], model: string): string {
  return createHash('sha256').update(JSON.stringify({ system, tools, model })).digest('hex')
}

function incrementalMessages(
  existing: NativeSession | undefined,
  signature: string,
  messages: AgentMessage[],
): AgentMessage[] | null {
  if (!existing || existing.signature !== signature) return null
  if (messages.length < existing.messageFingerprints.length) return null
  for (let index = 0; index < existing.messageFingerprints.length; index++) {
    if (fingerprint(messages[index]!) !== existing.messageFingerprints[index]) return null
  }
  // The assistant response is already native app-server history. GenOffice's
  // following tool results or user message are the only new events to inject.
  return messages.slice(existing.messageFingerprints.length).filter((m) => m.role !== 'assistant')
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined
}

function threadIdFrom(result: unknown): string {
  const id = optionalThreadId(result)
  if (!id) throw new Error('Codex app-server did not return a thread id')
  return id
}

function optionalThreadId(result: unknown): string | undefined {
  const thread = objectValue(objectValue(result)?.thread)
  return typeof thread?.id === 'string' && thread.id ? thread.id : undefined
}

function finalMessageFromTurn(params: unknown): string {
  const turn = objectValue(objectValue(params)?.turn)
  const items = Array.isArray(turn?.items) ? turn.items : []
  for (let index = items.length - 1; index >= 0; index--) {
    const item = objectValue(items[index])
    if (item?.type === 'agentMessage' && typeof item.text === 'string') return item.text
  }
  return ''
}

const bindingSecret = randomBytes(32)

async function chatGPTAccount(client: CodexAppServerClient): Promise<string> {
  const response = objectValue(await client.request('account/read', { refreshToken: false }))
  const account = objectValue(response?.account)
  if (account?.type !== 'chatgpt') {
    throw new Error('Codex CLI is not signed in. Run codex login, then try again.')
  }
  const user = response?.userId || account.email
  const workspace =
    objectValue(response?.workspaceRouting)?.chatgptAccountId || account.workspaceName
  if (typeof user !== 'string' || !user) throw new Error('Cannot verify the active Codex account')
  return createHmac('sha256', bindingSecret)
    .update(JSON.stringify([user, workspace]))
    .digest('hex')
}

/** Process-local permission binding. Never persist it or return account data to the renderer. */
export async function codexAccountBinding(): Promise<string> {
  return withClient(undefined, chatGPTAccount)
}

const CODEX_PERMISSION_PROFILE = 'genoffice'

/** A read-only sandbox still allows reading unrelated files. Require a confined
 * profile and opt out of Codex execution environments as well as native tools. */
export function codexThreadStartParams(
  config: AiProviderConfig,
  tempDir: string,
  disabledServers: Record<string, { enabled: false }> = {},
): Record<string, unknown> {
  return {
    ...(config.model.trim() ? { model: config.model.trim() } : {}),
    modelProvider: 'openai',
    cwd: tempDir,
    environments: [],
    approvalPolicy: 'never',
    serviceName: 'nativescience',
    baseInstructions: CODEX_BASE_INSTRUCTIONS,
    ephemeral: true,
    permissions: CODEX_PERMISSION_PROFILE,
    config: {
      mcp_servers: disabledServers,
      default_permissions: CODEX_PERMISSION_PROFILE,
      permissions: {
        [CODEX_PERMISSION_PROFILE]: { filesystem: { ':minimal': 'read', [tempDir]: 'read' } },
      },
    },
  }
}

export function activePermissionProfileId(result: unknown): string | undefined {
  const active = objectValue(objectValue(result)?.activePermissionProfile)
  return typeof active?.id === 'string' ? active.id : undefined
}

async function mcpInventory(client: CodexAppServerClient, threadId?: string) {
  const off: Record<string, { enabled: false }> = Object.create(null)
  let cursor: string | null = null
  for (let page = 0; page < 10; page++) {
    const response = objectValue(
      await client.request('mcpServerStatus/list', {
        threadId,
        detail: 'toolsAndAuthOnly',
        cursor,
        limit: 100,
      }),
    )
    if (!Array.isArray(response?.data)) throw new Error('Cannot verify Codex MCP isolation')
    for (const entry of response.data) {
      if (
        typeof entry?.name !== 'string' ||
        (threadId && (entry.runtimeStatus !== 'disabled' || Object.keys(entry.tools ?? {}).length))
      ) {
        throw new Error('Codex MCP isolation failed')
      }
      off[entry.name] = { enabled: false }
    }
    if (!response.nextCursor) return off
    if (typeof response.nextCursor !== 'string') break
    cursor = response.nextCursor
  }
  throw new Error('Cannot verify Codex MCP inventory')
}

async function startNativeThread(
  client: CodexAppServerClient,
  config: AiProviderConfig,
  tempDir: string,
): Promise<string> {
  const disabled = await mcpInventory(client)
  const result = objectValue(
    await client.request('thread/start', codexThreadStartParams(config, tempDir, disabled)),
  )
  const threadId = threadIdFrom(result)
  try {
    if (
      activePermissionProfileId(result) !== CODEX_PERMISSION_PROFILE ||
      result?.approvalPolicy !== 'never' ||
      result.modelProvider !== 'openai' ||
      objectValue(result.sandbox)?.type !== 'readOnly' ||
      !Array.isArray(result.instructionSources) ||
      result.instructionSources.length > 0
    ) {
      throw new Error('Cannot verify Codex isolation. Update the Codex CLI and retry.')
    }
    await mcpInventory(client, threadId)
    return threadId
  } catch (error) {
    void client.request('thread/delete', { threadId }).catch(() => undefined)
    throw error
  }
}

export interface CodexTurnTransport {
  request(method: string, params: unknown): Promise<unknown>
  onNotification(listener: (message: RpcMessage) => void): () => void
}

// Decode only a leading JSON text field. If the server changes field order,
// retain the final-response path. Never stream an argument or a partial escape.
class TextDeltas {
  private prefix = ''
  private opened = false
  private done = false
  private escape = ''
  private high = ''
  emitted = ''

  constructor(private readonly emit: (value: string) => void) {}

  push(chunk: string): void {
    if (this.done) return
    if (!this.opened) {
      this.prefix += chunk
      const match = /^\s*\{\s*"text"\s*:\s*"/.exec(this.prefix)
      if (!match) {
        if (this.prefix.length > 128) this.done = true
        return
      }
      chunk = this.prefix.slice(match[0].length)
      this.prefix = ''
      this.opened = true
    }
    let decoded = this.high
    this.high = ''
    for (const character of chunk) {
      if (this.escape) {
        this.escape += character
        if (this.escape.startsWith('\\u') && this.escape.length < 6) continue
        decoded += JSON.parse('"' + this.escape + '"')
        this.escape = ''
      } else if (character === '\\') {
        this.escape = character
      } else if (character === '"') {
        this.done = true
        break
      } else {
        decoded += character
      }
    }
    if (/[\uD800-\uDBFF]$/.test(decoded)) {
      this.high = decoded.slice(-1)
      decoded = decoded.slice(0, -1)
    }
    if (decoded) {
      this.emitted += decoded
      this.emit(decoded)
    }
  }
}

export async function waitForTurn(
  client: CodexTurnTransport,
  threadId: string,
  start: () => Promise<unknown>,
  signal: AbortSignal,
  cb: StreamCallbacks,
): Promise<string> {
  if (signal.aborted) throw cancelledError()
  let turnId = ''
  let finalText = ''
  let itemId = ''
  let interrupted = false
  const deltas = new TextDeltas(cb.onDelta)
  let settled = false
  return new Promise<string>((resolve, reject) => {
    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      unsubscribe()
      signal.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve(finalText)
    }
    const interrupt = () => {
      if (!turnId || interrupted) return
      interrupted = true
      void client.request('turn/interrupt', { threadId, turnId }).catch(() => undefined)
    }
    const onAbort = () => {
      interrupt()
      finish(cancelledError())
    }
    const unsubscribe = client.onNotification((message) => {
      if (settled) return
      if (message.method === 'transport/closed') {
        finish(new Error('Codex app-server closed during response'))
        return
      }
      const params = objectValue(message.params)
      if (params?.threadId !== threadId) return
      const turn = objectValue(params.turn)
      const eventTurnId = params.turnId ?? turn?.id
      if (turnId && eventTurnId && eventTurnId !== turnId) return
      if (typeof eventTurnId === 'string') turnId = eventTurnId
      try {
        cb.onActivity?.()
        if (message.method === 'item/agentMessage/delta') {
          if (typeof params.delta !== 'string') return
          const id = String(params.itemId ?? '')
          if (itemId && id !== itemId) throw new Error('Ambiguous Codex response')
          itemId = id
          deltas.push(params.delta)
        } else if (message.method === 'item/completed' || message.method === 'item/started') {
          const item = objectValue(params.item)
          if (
            item?.type === 'agentMessage' &&
            message.method === 'item/completed' &&
            typeof item.text === 'string'
          ) {
            finalText = item.text
          } else if (
            item?.type &&
            !['userMessage', 'reasoning', 'agentMessage', 'contextCompaction'].includes(
              String(item.type),
            )
          ) {
            interrupt()
            finish(new Error('Unexpected Codex native tool event'))
          }
        } else if (message.method === 'turn/completed') {
          if (turn?.status !== 'completed') {
            finish(
              turn?.status === 'interrupted' ? cancelledError() : new Error('Codex turn failed'),
            )
            return
          }
          finalText = finalMessageFromTurn(params) || finalText
          if (deltas.emitted) {
            const text = objectValue(JSON.parse(finalText))?.text
            if (typeof text !== 'string' || !text.startsWith(deltas.emitted))
              throw new Error('Codex stream diverged')
          }
          finish()
        } else if (message.method === 'error' && params.willRetry !== true) {
          finish(new Error('Codex turn failed'))
        }
      } catch {
        interrupt()
        finish(new Error('Invalid Codex response stream'))
      }
    })
    signal.addEventListener('abort', onAbort, { once: true })
    void Promise.resolve()
      .then(() => {
        if (signal.aborted) throw cancelledError()
        return start()
      })
      .then((result) => {
        const turn = objectValue(objectValue(result)?.turn)
        if (typeof turn?.id === 'string') turnId = turn.id
        if (signal.aborted) interrupt()
      })
      .catch((error) => finish(error instanceof Error ? error : new Error(String(error))))
  })
}

async function runCodexAppServer(
  config: AiProviderConfig,
  system: string,
  messages: AgentMessage[],
  tools: AgentToolDef[],
  maxTokens: number,
  cb: StreamCallbacks,
  expectedBinding?: string,
): Promise<void> {
  if (cb.signal.aborted) throw cancelledError()
  const nativeSessionId = cb.sessionId ?? `one-shot-${randomUUID()}`
  // One-shot chats and the connection test have no reusable transport id, so
  // their thread and temp dir are dropped as soon as the turn ends.
  const ephemeral = cb.sessionId === undefined
  await withClient(config.cliPath, async (client) => {
    if (cb.signal.aborted) throw cancelledError()
    const binding = await chatGPTAccount(client)
    if (expectedBinding !== undefined && expectedBinding !== binding)
      throw new Error('Codex account changed')
    const signature = binding + sessionSignature(system, tools, config.model.trim())
    let session = client.getSession(nativeSessionId)
    let nextMessages = incrementalMessages(session, signature, messages)
    if (!session || nextMessages === null) {
      if (session) client.deleteSession(nativeSessionId)
      const tempDir = await mkdtemp(join(tmpdir(), CODEX_TEMP_PREFIX))
      let threadId: string
      try {
        threadId = await startNativeThread(client, config, tempDir)
      } catch (error) {
        await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
        throw error
      }
      session = { threadId, signature, messageFingerprints: [], tempDir }
      client.setSession(nativeSessionId, session)
      nextMessages = messages
    }
    try {
      const imagePaths = await materializeImages(nextMessages, session.tempDir)
      const prompt = buildCodexAppServerPrompt(system, nextMessages, tools, maxTokens)
      if (binding !== (await chatGPTAccount(client))) throw new Error('Codex account changed')
      let streamed = 0
      const raw = await waitForTurn(
        client,
        session.threadId,
        () =>
          client.request('turn/start', {
            threadId: session.threadId,
            environments: [],
            input: [
              { type: 'text', text: prompt, text_elements: [] },
              ...imagePaths.map((path) => ({ type: 'localImage', path })),
            ],
            outputSchema: codexAppServerOutputSchema(tools),
          }),
        cb.signal,
        {
          ...cb,
          onDelta(text) {
            streamed += text.length
            cb.onDelta(text)
          },
        },
      )
      const turn = parseCodexAppServerTurn(raw, tools)
      session.messageFingerprints = messages.map(fingerprint)
      if (cb.signal.aborted) throw cancelledError()
      if (turn.text.length > streamed) cb.onDelta(turn.text.slice(streamed))
      for (const call of turn.toolCalls) {
        if (cb.signal.aborted) throw cancelledError()
        cb.onToolCall(call)
      }
    } catch (error) {
      client.deleteSession(nativeSessionId)
      throw error
    } finally {
      if (ephemeral) client.deleteSession(nativeSessionId)
    }
  })
}

export async function streamCodexAppServer(
  config: AiProviderConfig,
  system: string,
  messages: AgentMessage[],
  tools: AgentToolDef[],
  maxTokens: number,
  cb: StreamCallbacks,
): Promise<void> {
  const wd = createStreamWatchdog(cb.signal)
  return wd.guard(() =>
    runCodexAppServer(config, system, messages, tools, maxTokens, {
      ...cb,
      signal: wd.signal,
      onActivity: () => {
        wd.touch()
        cb.onActivity?.()
      },
    }),
  )
}

export async function chatCodexAppServer(
  config: AiProviderConfig,
  system: string,
  user: string,
  signal: AbortSignal,
  options: { expectedBinding?: string; maxTokens?: number } = {},
): Promise<AiChatResponse> {
  let content = ''
  // No sessionId: a one-shot chat/connection test is not reused, so it runs as
  // an ephemeral turn whose thread and temp dir are dropped when it ends.
  await runCodexAppServer(
    config,
    system,
    [{ role: 'user', text: user }],
    [],
    options.maxTokens ?? 1024,
    {
      signal,
      onDelta: (text) => {
        content += text
      },
      onToolCall: () => undefined,
    },
    options.expectedBinding,
  )
  return content
    ? { ok: true, content }
    : { ok: false, error: 'Codex app-server returned no content' }
}

export async function listCodexModels(cliPath?: string): Promise<CodexModelCatalog> {
  return withClient(cliPath, async (client) => {
    await chatGPTAccount(client)
    const models: string[] = []
    let defaultModel = ''
    let cursor: string | null = null
    for (let page = 0; page < MAX_MODEL_PAGES; page++) {
      const result = objectValue(
        await client.request('model/list', { cursor, limit: 100, includeHidden: false }),
      )
      const data = Array.isArray(result?.data) ? result.data : []
      for (const value of data) {
        const entry = objectValue(value) as ModelEntry | undefined
        if (!entry || entry.hidden === true) continue
        const id =
          typeof entry.id === 'string'
            ? entry.id
            : typeof entry.model === 'string'
              ? entry.model
              : ''
        if (!id || models.includes(id)) continue
        models.push(id)
        if (entry.isDefault === true) defaultModel = id
      }
      cursor = typeof result?.nextCursor === 'string' ? result.nextCursor : null
      if (!cursor) break
    }
    if (!defaultModel) defaultModel = models[0] ?? ''
    return { models, defaultModel }
  })
}
