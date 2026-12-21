import { spawn } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import http from 'node:http'
import path from 'node:path'
import { killProcessTree } from '../host/killTree'
import {
  DEFAULT_MAX_SIDECAR_RESTART_ATTEMPTS,
  DEFAULT_SIDECAR_RESTART_WINDOW_MS,
  SIDECAR_BACKOFF_SCHEDULE_MS,
  SIDECAR_RESTART_STABLE_RESET_MS,
  isCrashLoop,
  nextBackoffMs,
  recordRestartAttempt,
  shouldRestartSidecar,
} from './catsRestartPolicy'
import type { CatsToolBroker } from './CatsToolBroker'
import type { CatsToolRequest } from './CatsPermissionPolicy'
import type { HostAllowedMcpTool } from '../../shared/agentHostProtocol'
import type { CatAgentRunRequest, CatsAgentHostRunner } from './CatsAgentHostRunner'
import { normalizeCatsAllowedMcpTools, normalizeCatsAllowedSkills } from './CatsAgentHostRunner'
import { resolveCatsRuntimePaths, type CatsRuntimePaths } from './catsRuntimePaths'
import {
  sanitizeApprovalActsForReference,
  sanitizeApprovalReferenceString,
} from './CatsApprovalStore'

/**
 * Cats sidecar process supervisor + IPC bridge (Batch 1, Slice A).
 *
 * Owns everything the renderer must never see: the spawned Python process,
 * the cats owner-session token (Authorization: Bearer) and its CSRF token
 * (X-Cats-CSRF). The renderer only ever talks through `request()` /
 * `openSse()` / `closeSse()` and receives sanitized results.
 */

export type CatsBridgeState = 'stopped' | 'starting' | 'ready' | 'error'

export interface CatsBridgeStatus {
  state: CatsBridgeState
  port?: number
  baseUrl?: string
  error?: string
}

export type CatsHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

export interface CatsBridgeRequest {
  method: CatsHttpMethod
  path: string
  body?: unknown
  headers?: Record<string, string>
  responseType?: 'json' | 'blob'
  signal?: AbortSignal
}

function combineAbortSignals(first: AbortSignal, second: AbortSignal): AbortSignal {
  const anyFn = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any
  if (typeof anyFn === 'function') return anyFn.call(AbortSignal, [first, second])
  const controller = new AbortController()
  const forward = (source: AbortSignal) => {
    if (!controller.signal.aborted) controller.abort((source as unknown as { reason?: unknown }).reason)
  }
  if (first.aborted) {
    forward(first)
  } else if (second.aborted) {
    forward(second)
  } else {
    first.addEventListener('abort', () => forward(first), { once: true })
    second.addEventListener('abort', () => forward(second), { once: true })
  }
  return controller.signal
}

export interface CatsBridgeErrorInfo {
  code: string
  message: string
}

export interface CatsBridgeResponse<T = unknown> {
  ok: boolean
  status: number
  data?: T
  base64?: string
  contentType?: string
  error?: CatsBridgeErrorInfo
}

export interface CatsSseParams {
  subId?: string
  catId?: string
  lastEventId?: string
}

export interface CatsSseEventPayload {
  subId: string
  id?: string
  event: string
  data: unknown
}

export interface CatsSseErrorPayload {
  subId: string
  error: string
}

export interface CatsSseSink {
  send(channel: string, payload: unknown): void
  isDestroyed?(): boolean
}

export interface CatsChildProcessLike {
  pid?: number
  stdout: NodeJS.ReadableStream | null
  stderr: NodeJS.ReadableStream | null
  on(event: string, listener: (...args: any[]) => void): unknown
  kill?(signal?: NodeJS.Signals | number): boolean
}

export type CatsSpawnFn = (
  command: string,
  args: string[],
  options: {
    cwd?: string
    env: NodeJS.ProcessEnv
    stdio: ['ignore', 'pipe', 'pipe']
    windowsHide: boolean
  }
) => CatsChildProcessLike

export interface CatsLogger {
  info(message: string): void
  warn(message: string): void
  error(message: string): void
}

/** Batch B3: crash backoff / crash-loop guard knobs (see catsRestartPolicy.ts). */
export interface CatsSidecarRestartPolicyConfig {
  /** Crashes tolerated inside one window before auto-restart is halted. */
  maxAttempts: number
  /** Sliding crash-count window. */
  windowMs: number
  /** Ready uptime after which the crash counter is cleared again. */
  stableResetMs: number
  /** Backoff table indexed by restart attempt (1-based); beyond the table reuses the last entry. */
  backoffMs: readonly number[]
}

/** Read-only diagnostics for the restart supervisor (status stays `CatsBridgeStatus`). */
export interface CatsSidecarRestartDiagnostics {
  /** Crashes recorded inside the active window. */
  attempts: number
  /** Epoch ms when the active crash window started, or null. */
  windowStartedAt: number | null
  /** Epoch ms when the current child became ready, or null. */
  readySince: number | null
  /** True once maxAttempts was hit and auto-restart is halted until the window slides out or stop(). */
  halted: boolean
  /** Epoch ms of the scheduled auto-restart, or null when none is pending. */
  nextRestartAt: number | null
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
    ;(timer as { unref?: () => void }).unref?.()
  }
}

export interface CatsSidecarManagerOptions {
  /** `<userData>/cats` — SQLite db + workspace root for cats. */
  dataDir: string
  /** `<userData>/agent-config.json` — Native Science provider/model config. */
  configPath: string
  /** `sidecar/cats_host.py`; defaults to resolveCatsRuntimePaths(...).scriptPath. */
  scriptPath?: string
  /** cats source checkout (read-only) or staged runtime root; resolved by resolveCatsRuntimePaths. */
  catsRepoPath?: string
  /** cats python (explicit override; otherwise resolved by resolveCatsRuntimePaths). */
  pythonPath?: string
  /** Electron app.isPackaged; omit/false keeps the dev runtime layout. */
  isPackaged?: boolean
  /** Electron process.resourcesPath (packaged extraResources root). */
  resourcesPath?: string
  /** Electron app.getAppPath() (dev repo root, used for the default script path). */
  appPath?: string
  /** Test/diagnostic override for the dev checkout fallback (default D:\workspace\nexuscode\cats). */
  devDefaultRepoPath?: string
  /** Origin presented to the sidecar, default `http://localhost:5173`. */
  origin?: string
  /** Fixed sidecar port; omit/0 to let the sidecar pick an ephemeral loopback port. */
  port?: number
  startupTimeoutMs?: number
  requestTimeoutMs?: number
  env?: NodeJS.ProcessEnv
  spawnFn?: CatsSpawnFn
  fetchFn?: typeof fetch
  killTreeFn?: (pid: number) => Promise<void> | void
  logger?: CatsLogger
  /** Optional host-side read-only tool broker; enables loopback Tool RPC for the sidecar. */
  toolBroker?: CatsToolBroker
  /** Optional AgentHost runner; enables /internal/cats/agent-run NDJSON bridge. */
  agentHostRunner?: CatsAgentHostRunner
  /** T5: optional host skills catalog bridge (AgentHost `skills.catsCatalog`). */
  skillCatalogBridge?: CatsSkillCatalogBridge
  /** Optional callback fired once the sidecar reaches ready (e.g. start automation daemon). */
  onReady?: () => void
  /** Batch B3: optional overrides for the crash backoff / crash-loop policy. */
  restartPolicy?: Partial<CatsSidecarRestartPolicyConfig>
}

export const CATS_IPC = {
  status: 'cats:status',
  ensureStarted: 'cats:ensure-started',
  request: 'cats:request',
  sseOpen: 'cats:sse-open',
  sseClose: 'cats:sse-close',
  sseEvent: 'cats:sse-event',
  sseError: 'cats:sse-error',
} as const

const DEFAULT_ORIGIN = 'http://localhost:5173'
const DEFAULT_STARTUP_TIMEOUT_MS = 30_000
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const TOOL_RPC_PATH = '/internal/cats/tool-rpc'
const TOOL_CATALOG_PATH = '/internal/cats/tool-catalog'
const AGENT_RUN_PATH = '/internal/cats/agent-run'
const AGENT_RUN_CANCEL_PATH = '/internal/cats/agent-run/cancel'
const MAX_TOOL_RPC_BODY_BYTES = 1024 * 1024
const SESSION_ISSUER = 'gui'
const API_PREFIX = '/api/cats'
const ALLOWED_METHODS: ReadonlySet<string> = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])
/** Caller-supplied headers that would shadow main-process credentials are dropped. */
const RESERVED_HEADERS: ReadonlySet<string> = new Set([
  'authorization',
  'origin',
  'x-cats-csrf',
  'x-csrf-token',
  'x-csrftoken',
  'cookie',
  'host',
  'content-length',
  // Batch REL-2: only the main-process FeishuWsService config fetch may set
  // this header; renderer-supplied copies are stripped by buildHeaders.
  'x-cats-internal-feishu-ws',
])

interface CatsSession {
  token: string
  csrf: string
}

interface SseSubscription {
  controller: AbortController
  sink: CatsSseSink
  closed: boolean
}

interface ResolvedOptions {
  dataDir: string
  configPath: string
  scriptPath: string
  catsRepoPath: string
  pythonPath: string
  /** Which tier resolveCatsRuntimePaths selected (diagnostics / error messages only). */
  runtimeSource: CatsRuntimePaths['source']
  origin: string
  port?: number
  startupTimeoutMs: number
  requestTimeoutMs: number
  env: NodeJS.ProcessEnv
  spawnFn: CatsSpawnFn
  fetchFn: typeof fetch
  killTreeFn: (pid: number) => Promise<void> | void
  logger: CatsLogger
  toolBroker?: CatsToolBroker
  agentHostRunner?: CatsAgentHostRunner
  skillCatalogBridge?: CatsSkillCatalogBridge
  onReady?: () => void
  restartPolicy: CatsSidecarRestartPolicyConfig
}

export interface CatsSkillCatalogEntry {
  name: string
  description: string
}

/** T5: host-side skills catalog provider injected into the tool-catalog response. */
export interface CatsSkillCatalogBridge {
  listSkills(workspacePath?: string): Promise<unknown> | unknown
}

export type ParsedCatsCatalogWorkspacePath =
  | { valid: true; workspacePath?: string }
  | { valid: false }

/**
 * H1A/T5 P2-2: validate optional tool-catalog `workspacePath`.
 * Absent/empty -> default workspace; non-string/control chars/overlong/non-absolute -> invalid (400 fail-closed).
 */
export function parseCatsCatalogWorkspacePath(raw: unknown): ParsedCatsCatalogWorkspacePath {
  if (raw === undefined || raw === null) return { valid: true }
  if (typeof raw !== 'string') return { valid: false }
  const trimmed = raw.trim()
  if (!trimmed) return { valid: true }
  if (trimmed.length > 4096) return { valid: false }
  if (/[\u0000-\u001f\u007f-\u009f]/.test(trimmed)) return { valid: false }
  const absolute =
    path.isAbsolute(trimmed) ||
    path.posix.isAbsolute(trimmed) ||
    /^[A-Za-z]:[\\/]/.test(trimmed) ||
    trimmed.startsWith('\\\\')
  if (!absolute) return { valid: false }
  return { valid: true, workspacePath: trimmed }
}

/** Normalize the host skills catalog to `{ name, description }`, dropping anything else. */
export function normalizeCatsSkillCatalog(raw: unknown): CatsSkillCatalogEntry[] {
  if (!Array.isArray(raw)) return []
  const out: CatsSkillCatalogEntry[] = []
  const seen = new Set<string>()
  for (const item of raw.slice(0, 256)) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const name = rec.name
    if (typeof name !== 'string' || !name || name.length > 128) continue
    if (/[\u0000-\u001f\u007f-\u009f]/.test(name)) continue
    if (seen.has(name)) continue
    seen.add(name)
    out.push({ name, description: typeof rec.description === 'string' ? rec.description : '' })
  }
  return out
}

/**
 * T5: parse `/internal/cats/agent-run` policy fields (camelCase + snake_case).
 * Anything malformed is dropped fail-closed; no raw caller object is forwarded.
 */
export function parseCatsAgentRunPolicy(raw: Record<string, unknown>): {
  allowedMcpTools: HostAllowedMcpTool[]
  allowedSkills: string[]
} {
  return {
    allowedMcpTools: normalizeCatsAllowedMcpTools(raw.allowedMcpTools ?? raw.allowed_mcp_tools),
    allowedSkills: normalizeCatsAllowedSkills(raw.allowedSkills ?? raw.allowed_skills),
  }
}

/**
 * B-SIDECAR-ACTS (P0D WP4 R1): forward agent-run reference fields from the HTTP body
 * (actsFor/acts_for, sessionId/session_id) into CatAgentRunRequest. Reference-only
 * passthrough: no trust is added, values are sanitized with the same helpers as the
 * Runner, missing/invalid values are omitted, and the caller object is never spread.
 * sessionId here is only a hint; the Runner keeps deriving the authoritative sessionId.
 */
export function parseCatsAgentRunReferences(raw: Record<string, unknown>): {
  actsFor?: string
  sessionId?: string
} {
  // Same camelCase-over-snake_case precedence as CatsAgentHostRunner.
  const rawActsFor = raw.actsFor !== undefined ? raw.actsFor : raw.acts_for
  const rawSessionId = raw.sessionId !== undefined ? raw.sessionId : raw.session_id
  const actsFor = sanitizeApprovalActsForReference(rawActsFor)
  const sessionId = sanitizeApprovalReferenceString(rawSessionId)
  return {
    ...(actsFor !== undefined ? { actsFor } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
  }
}

const DEFAULT_LOGGER: CatsLogger = {
  info: message => console.log(`[cats] ${message}`),
  warn: message => console.warn(`[cats] ${message}`),
  error: message => console.error(`[cats] ${message}`),
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function isValidCatsPath(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return false
  if (/[\x00-\x1f\x7f\s\\]/.test(raw)) return false
  if (raw !== API_PREFIX && !raw.startsWith(`${API_PREFIX}/`) && !raw.startsWith(`${API_PREFIX}?`)) return false
  if (raw.includes('//')) return false
  try {
    const parsed = new URL(raw, 'http://127.0.0.1')
    if (parsed.origin !== 'http://127.0.0.1') return false
    if (parsed.pathname !== API_PREFIX && !parsed.pathname.startsWith(`${API_PREFIX}/`)) return false
    const decoded = decodeURIComponent(parsed.pathname)
    if (decoded.split('/').some(segment => segment === '..' || segment === '.')) return false
  } catch {
    return false
  }
  return true
}

function parseSseFrame(rawFrame: string): { id?: string; event: string; data: unknown } | null {
  let id: string | undefined
  let event = ''
  const dataLines: string[] = []
  for (const line of rawFrame.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue
    const separator = line.indexOf(':')
    const field = separator === -1 ? line : line.slice(0, separator)
    let value = separator === -1 ? '' : line.slice(separator + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'id') id = value
    else if (field === 'event') event = value
    else if (field === 'data') dataLines.push(value)
  }
  const eventName = event || 'message'
  if (dataLines.length === 0) {
    return event ? { id, event: eventName, data: undefined } : null
  }
  const rawData = dataLines.join('\n')
  let data: unknown = rawData
  try {
    data = JSON.parse(rawData)
  } catch {
    // Non-JSON keep-alive/error payloads are forwarded verbatim.
  }
  return { id, event: eventName, data }
}

export class CatsSidecarManager {
  private readonly opts: ResolvedOptions
  private status: CatsBridgeStatus = { state: 'stopped' }
  private child: CatsChildProcessLike | null = null
  private startPromise: Promise<CatsBridgeStatus> | null = null
  /** J2AP/J2AI-08: invalidates in-flight startup callbacks when stop()/a newer start wins. */
  private startGeneration = 0
  private session: CatsSession | null = null
  private readonly sseSubs = new Map<string, SseSubscription>()
  private stopping = false
  private toolRpcServer: http.Server | null = null
  private toolRpcUrl: string | null = null
  private toolCatalogUrl: string | null = null
  private agentRunUrl: string | null = null
  private agentRunCancelUrl: string | null = null
  /** Standalone-only tool RPC bearer token; always null in agentHost mode (J2Y). */
  private toolRpcToken: string | null = null
  /** Dedicated agent-run bearer token; never shared with toolRpcToken (J2Y). */
  private agentRunToken: string | null = null
  // Batch B3: resident self-healing (crash backoff + crash-loop guard).
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  private stabilityTimer: ReturnType<typeof setTimeout> | null = null
  private restartAttempts = 0
  private restartWindowStartedAt: number | null = null
  private restartHalted = false
  private readySince: number | null = null
  private nextRestartAt: number | null = null

  constructor(options: CatsSidecarManagerOptions) {
    const env = options.env ?? process.env
    // Legacy dev behaviour: even with an explicit per-call env object, a
    // process-level CATS_REPO_PATH was honored when the per-call env omitted it.
    const runtimeEnv: NodeJS.ProcessEnv = { ...env }
    if (options.env && !runtimeEnv.CATS_REPO_PATH && process.env.CATS_REPO_PATH) {
      runtimeEnv.CATS_REPO_PATH = process.env.CATS_REPO_PATH
    }
    // Explicit constructor overrides are caller intent and win over all tiers.
    if (options.catsRepoPath) runtimeEnv.CATS_REPO_PATH = options.catsRepoPath
    if (options.pythonPath) runtimeEnv.CATS_PYTHON = options.pythonPath
    const runtime = resolveCatsRuntimePaths({
      env: runtimeEnv,
      isPackaged: options.isPackaged ?? false,
      resourcesPath: options.resourcesPath ?? '',
      appPath: options.appPath ?? process.cwd(),
      devDefaultRepoPath: options.devDefaultRepoPath,
    })
    const catsRepoPath = options.catsRepoPath ?? runtime.catsRepoPath
    const pythonPath = options.pythonPath ?? runtime.pythonPath
    const scriptPath = options.scriptPath ?? runtime.scriptPath
    this.opts = {
      dataDir: options.dataDir,
      configPath: options.configPath,
      scriptPath,
      catsRepoPath,
      pythonPath,
      runtimeSource: runtime.source,
      origin: options.origin ?? DEFAULT_ORIGIN,
      port: options.port && options.port > 0 ? options.port : undefined,
      startupTimeoutMs: options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
      requestTimeoutMs: options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      env,
      spawnFn:
        options.spawnFn ??
        ((command, args, spawnOptions) => spawn(command, args, spawnOptions) as unknown as CatsChildProcessLike),
      fetchFn: options.fetchFn ?? globalThis.fetch.bind(globalThis),
      killTreeFn: options.killTreeFn ?? (pid => killProcessTree(pid)),
      logger: options.logger ?? DEFAULT_LOGGER,
      toolBroker: options.toolBroker,
      agentHostRunner: options.agentHostRunner,
      skillCatalogBridge: options.skillCatalogBridge,
      onReady: options.onReady,
      restartPolicy: {
        maxAttempts: options.restartPolicy?.maxAttempts ?? DEFAULT_MAX_SIDECAR_RESTART_ATTEMPTS,
        windowMs: options.restartPolicy?.windowMs ?? DEFAULT_SIDECAR_RESTART_WINDOW_MS,
        stableResetMs: options.restartPolicy?.stableResetMs ?? SIDECAR_RESTART_STABLE_RESET_MS,
        backoffMs: options.restartPolicy?.backoffMs ?? SIDECAR_BACKOFF_SCHEDULE_MS,
      },
    }
  }

  getStatus(): CatsBridgeStatus {
    return { ...this.status }
  }

  /** Read-only snapshot of the resolved runtime paths (no secrets; paths only). */
  getResolvedRuntimePaths(): {
    catsRepoPath: string
    pythonPath: string
    scriptPath: string
    source: CatsRuntimePaths['source']
  } {
    return {
      catsRepoPath: this.opts.catsRepoPath,
      pythonPath: this.opts.pythonPath,
      scriptPath: this.opts.scriptPath,
      source: this.opts.runtimeSource,
    }
  }

  /** Batch B3: read-only snapshot of the crash backoff / crash-loop counters. */
  getRestartDiagnostics(): CatsSidecarRestartDiagnostics {
    return {
      attempts: this.restartAttempts,
      windowStartedAt: this.restartWindowStartedAt,
      readySince: this.readySince,
      halted: this.restartHalted,
      nextRestartAt: this.nextRestartAt,
    }
  }

  async ensureStarted(): Promise<CatsBridgeStatus> {
    if (this.restartHalted) {
      // Crash-loop guard: keep the error state and refuse to spawn again until
      // the sliding window has elapsed (or stop() clears the supervisor state).
      // This also prevents request()/polling callers from driving an infinite
      // spawn-crash loop after auto-restart was halted.
      if (!this.isRestartWindowExpired(Date.now())) return this.getStatus()
      this.opts.logger.warn('sidecar crash window elapsed; allowing a fresh start attempt')
      this.restartHalted = false
      this.restartAttempts = 0
      this.restartWindowStartedAt = null
    }
    if (this.status.state === 'ready') {
      this.notifyReady(this.getStatus())
      return this.getStatus()
    }
    if (this.startPromise) {
      return this.startPromise.then(status => {
        this.notifyReady(status)
        return status
      })
    }
    this.startPromise = this.startInternal().finally(() => {
      this.startPromise = null
    })
    return this.startPromise.then(status => {
      this.notifyReady(status)
      return status
    })
  }

  private notifyReady(status: CatsBridgeStatus): void {
    if (status.state !== 'ready') return
    try {
      this.opts.onReady?.()
    } catch {
      // onReady is an auxiliary hook; it must never fail sidecar startup.
    }
  }

  // -------------------------------------------------------------------------
  // Crash backoff / crash-loop guard (Batch B3)
  // -------------------------------------------------------------------------
  private clearRestartTimer(): void {
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    this.nextRestartAt = null
  }

  private clearStabilityTimer(): void {
    if (this.stabilityTimer !== null) {
      clearTimeout(this.stabilityTimer)
      this.stabilityTimer = null
    }
  }

  private clearRestartTimers(): void {
    this.clearRestartTimer()
    this.clearStabilityTimer()
  }

  private isRestartWindowExpired(now: number): boolean {
    const started = this.restartWindowStartedAt
    if (started === null) return true
    return now < started || now - started >= this.opts.restartPolicy.windowMs
  }

  /**
   * Called once a restarted child reaches ready: after `stableResetMs` of
   * uninterrupted ready uptime the crash counter / window are cleared, so an
   * occasional crash does not accumulate forever — while a child that keeps
   * dying shortly after ready still trips the crash-loop guard.
   */
  private scheduleStabilityReset(): void {
    this.clearStabilityTimer()
    const readyAt = this.readySince
    const delay = this.opts.restartPolicy.stableResetMs
    if (readyAt === null || !(delay > 0)) return
    const timer = setTimeout(() => {
      this.stabilityTimer = null
      if (this.readySince !== readyAt || this.status.state !== 'ready') return
      if (this.restartAttempts === 0 && this.restartWindowStartedAt === null && !this.restartHalted) return
      this.opts.logger.info(`sidecar stable for ${delay}ms; clearing crash counter (was ${this.restartAttempts})`)
      this.restartAttempts = 0
      this.restartWindowStartedAt = null
      this.restartHalted = false
    }, delay)
    unrefTimer(timer)
    this.stabilityTimer = timer
  }

  /**
   * Unexpected child exit while the supervisor was not stopping: count the
   * crash, consult the pure restart policy, then either arm a single backoff
   * timer (which calls ensureStarted()) or halt in `error` with a visible log.
   */
  private handleUnexpectedExit(
    exitCode: number | null,
    signal: NodeJS.Signals | null,
    detail: string,
    readyForMs: number | null,
    now: number
  ): void {
    if (this.stopping) return
    const policy = this.opts.restartPolicy
    // A sidecar that stayed healthy for the stability period starts a fresh
    // crash window; a flapping one keeps accumulating inside the current window.
    const stableRun = readyForMs !== null && readyForMs >= policy.stableResetMs
    const freshWindow = stableRun || this.isRestartWindowExpired(now)
    const next = recordRestartAttempt({
      attempts: freshWindow ? 0 : this.restartAttempts,
      windowStartedAt: freshWindow ? null : this.restartWindowStartedAt,
      now,
      windowMs: policy.windowMs,
    })
    this.restartAttempts = next.attempts
    this.restartWindowStartedAt = next.windowStartedAt
    this.restartHalted = false

    const canRestart = shouldRestartSidecar({
      exitCode,
      signal,
      stopping: this.stopping,
      attempts: next.attempts,
      windowStartedAt: next.windowStartedAt,
      now,
      maxAttempts: policy.maxAttempts,
      windowMs: policy.windowMs,
    })

    if (!canRestart) {
      this.clearRestartTimer()
      this.restartHalted = true
      const crashLoop = isCrashLoop({
        attempts: next.attempts,
        windowStartedAt: next.windowStartedAt,
        now,
        maxAttempts: policy.maxAttempts,
        windowMs: policy.windowMs,
      })
      const windowLabel = `${Math.round(policy.windowMs / 60_000)}min`
      const message = `${detail}; ${crashLoop ? 'crash loop' : 'restart limit'}: ${next.attempts}/${policy.maxAttempts} crashes within ${windowLabel} window; auto-restart halted`
      this.status = { state: 'error', error: message }
      this.opts.logger.error(
        `auto-restart halted (${crashLoop ? 'crash_loop' : 'restart_limit'}): attempts=${next.attempts}/${policy.maxAttempts} window=${windowLabel} ${detail}`
      )
      this.nextRestartAt = null
      return
    }

    const delay = nextBackoffMs(next.attempts, policy.backoffMs)
    this.clearRestartTimer()
    this.status = {
      state: 'error',
      error: `${detail}; auto-restart in ${delay}ms (attempt ${next.attempts}/${policy.maxAttempts})`,
    }
    const attempt = next.attempts
    this.opts.logger.warn(
      `scheduling sidecar auto-restart in ${delay}ms (attempt ${attempt}/${policy.maxAttempts}) after: ${detail}`
    )
    const timer = setTimeout(() => {
      this.restartTimer = null
      this.nextRestartAt = null
      if (this.stopping || this.restartHalted) return
      // A manual start (or the parent) already recovered or is starting: skip.
      if (this.status.state === 'ready' || this.status.state === 'starting' || this.startPromise) return
      this.opts.logger.warn(`auto-restarting sidecar (attempt ${attempt}/${policy.maxAttempts})`)
      void this.ensureStarted().catch((error: unknown) => {
        this.opts.logger.error(`auto-restart failed: ${errorMessage(error)}`)
      })
    }, delay)
    unrefTimer(timer)
    this.restartTimer = timer
    this.nextRestartAt = now + delay
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------
  private buildSpawnEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      ...this.opts.env,
      CATS_REPO_PATH: this.opts.catsRepoPath,
      CATS_DATA_DIR: this.opts.dataDir,
      CATS_HOST_CONFIG_PATH: this.opts.configPath,
      // Keep the sidecar's Origin whitelist in lockstep with the Origin header
      // we actually send, so a custom origin never mismatches cats_host defaults.
      CATS_ALLOWED_ORIGINS: this.opts.origin,
      PYTHONUNBUFFERED: '1',
      // Project convention: keep scratch files off the system drive.
      TEMP: this.opts.env.CATS_TEMP_DIR || 'D:\\Temp',
      TMP: this.opts.env.CATS_TEMP_DIR || 'D:\\Temp',
    }
    // Packaged builds run the staged runtime at <catsRepoPath>; expose the
    // runtime root (cats package) and staged site-packages to the child even
    // if the launcher's .pth is unavailable. Dev has no site-packages sibling,
    // so this is a harmless no-op there.
    const pythonPathEntries = [
      this.opts.catsRepoPath,
      path.join(this.opts.catsRepoPath, 'site-packages'),
    ]
    if (this.opts.env.PYTHONPATH) pythonPathEntries.push(this.opts.env.PYTHONPATH)
    env.PYTHONPATH = pythonPathEntries.join(path.delimiter)
    delete env.CATS_PYTHON
    if (this.opts.port) env.CATS_PORT = String(this.opts.port)
    else delete env.CATS_PORT
    // J2Y/NEW-01: the legacy tool RPC execution stack is standalone-only. Never
    // inherit caller-supplied CATS_TOOL_RPC_* env into an agentHost sidecar.
    delete env.CATS_TOOL_RPC_URL
    delete env.CATS_TOOL_RPC_TOKEN
    delete env.CATS_TOOL_RPC_CATALOG_URL
    if (!this.opts.agentHostRunner && this.toolRpcUrl && this.toolRpcToken) {
      env.CATS_TOOL_RPC_URL = this.toolRpcUrl
      env.CATS_TOOL_RPC_TOKEN = this.toolRpcToken
      if (this.toolCatalogUrl) env.CATS_TOOL_RPC_CATALOG_URL = this.toolCatalogUrl
    }
    delete env.CATS_AGENT_RUN_URL
    delete env.CATS_AGENT_RUN_CANCEL_URL
    delete env.CATS_AGENT_RUN_TOKEN
    if (this.opts.agentHostRunner) {
      // F02: production AgentHost wiring must never be able to fall back to the
      // legacy HostProviderTransport -> CatsToolBroker tool-execution path via
      // an inherited/overridden CATS_AGENT_HOST_MODE=0. Fail closed if the
      // loopback AgentHost endpoints were not provisioned.
      if (!this.agentRunUrl || !this.agentRunCancelUrl || !this.agentRunToken) {
        throw new Error(
          'CATS_AGENT_HOST_MODE=1 requires agentRunUrl, agentRunCancelUrl and agentRunToken when agentHostRunner is configured'
        )
      }
      // J2Y/NEW-01: agentHost mode must never carry a tool RPC credential/token.
      if (this.toolRpcToken || this.toolRpcUrl || this.toolCatalogUrl) {
        throw new Error('CATS_AGENT_HOST_MODE=1 refuses to expose tool RPC credentials')
      }
      env.CATS_AGENT_HOST_MODE = '1'
      env.CATS_AGENT_RUN_URL = this.agentRunUrl
      env.CATS_AGENT_RUN_CANCEL_URL = this.agentRunCancelUrl
      env.CATS_AGENT_RUN_TOKEN = this.agentRunToken
    } else {
      env.CATS_AGENT_HOST_MODE = this.opts.env.CATS_AGENT_HOST_MODE ?? '0'
    }
    return env
  }

  private isAuthorizedBearer(authHeader: string | undefined, expectedToken: string | null): boolean {
    if (!expectedToken || !authHeader) return false
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim())
    if (!match) return false
    const provided = Buffer.from(match[1], 'utf8')
    const expected = Buffer.from(expectedToken, 'utf8')
    if (provided.length !== expected.length) return false
    return timingSafeEqual(provided, expected)
  }

  private isAuthorizedToolRpc(authHeader: string | undefined): boolean {
    return this.isAuthorizedBearer(authHeader, this.toolRpcToken)
  }

  private isAuthorizedAgentRun(authHeader: string | undefined): boolean {
    return this.isAuthorizedBearer(authHeader, this.agentRunToken)
  }

  private startToolRpcServer(
    broker?: CatsToolBroker,
    agentHostRunner?: CatsAgentHostRunner,
    skillCatalogBridge?: CatsSkillCatalogBridge,
    generation = this.startGeneration
  ): Promise<boolean> {
    this.stopToolRpcServer()
    // J2Y/NEW-01: agentHost mode is authoritative. Even if a caller passes a
    // legacy toolBroker (or inherited tool RPC env), the tool-rpc/tool-catalog
    // routes are not registered and no tool RPC token is minted.
    const effectiveBroker = agentHostRunner ? undefined : broker
    const effectiveSkillCatalogBridge = effectiveBroker ? skillCatalogBridge : undefined
    const toolToken = effectiveBroker ? randomBytes(32).toString('hex') : null
    let agentToken: string | null = agentHostRunner ? randomBytes(32).toString('hex') : null
    if (toolToken && agentToken === toolToken) agentToken = randomBytes(32).toString('hex')
    const server = http.createServer((req, res) => {
      const isToolPath =
        !!effectiveBroker && (req.url === TOOL_RPC_PATH || req.url === TOOL_CATALOG_PATH)
      const isAgentPath =
        !!agentHostRunner &&
        (req.url === AGENT_RUN_PATH || req.url === AGENT_RUN_CANCEL_PATH)
      const knownPath = isToolPath || isAgentPath
      if (req.method !== 'POST' || !knownPath) {
        res.writeHead(knownPath ? 405 : 404, {
          'content-type': 'application/json',
        })
        res.end(JSON.stringify({ error: { code: 'not_found', message: 'not found' } }))
        return
      }
      // Tokens are channel-scoped: the agent-run token can never authorize the
      // legacy tool RPC (and vice versa).
      const authorized = isAgentPath
        ? this.isAuthorizedAgentRun(req.headers.authorization)
        : this.isAuthorizedToolRpc(req.headers.authorization)
      if (!authorized) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'unauthorized', message: 'invalid or missing bearer token' } }))
        return
      }
      const requestUrl = req.url
      const chunks: Buffer[] = []
      let totalBytes = 0
      let aborted = false
      req.on('data', (chunk: Buffer) => {
        if (aborted) return
        totalBytes += chunk.length
        if (totalBytes > MAX_TOOL_RPC_BODY_BYTES) {
          aborted = true
          res.writeHead(413, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { code: 'payload_too_large', message: 'request body too large' } }))
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => {
        if (aborted) return
        let payload: unknown
        try {
          payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { code: 'invalid_json', message: 'request body must be valid JSON' } }))
          return
        }
        if (requestUrl === AGENT_RUN_PATH && agentHostRunner) {
          const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>
          const runId = String(raw.runId ?? raw.run_id ?? '').trim()
          const catId = String(raw.catId ?? raw.cat_id ?? '').trim()
          const generation = Number(raw.generation ?? 1)
          if (!runId || !catId) {
            res.writeHead(400, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: { code: 'invalid_request', message: 'run_id and cat_id are required' } }))
            return
          }
          const runPolicy = parseCatsAgentRunPolicy(raw)
          const runRefs = parseCatsAgentRunReferences(raw)
          const runReq: CatAgentRunRequest = {
            runId,
            catId,
            generation: Number.isFinite(generation) && generation > 0 ? generation : 1,
            catName: typeof (raw.catName ?? raw.cat_name) === 'string' ? String(raw.catName ?? raw.cat_name) : undefined,
            soulPrompt: typeof (raw.soulPrompt ?? raw.soul_prompt) === 'string' ? String(raw.soulPrompt ?? raw.soul_prompt) : undefined,
            capabilitySummary:
              typeof (raw.capabilitySummary ?? raw.capability_summary) === 'string'
                ? String(raw.capabilitySummary ?? raw.capability_summary)
                : undefined,
            workspacePath:
              typeof (raw.workspacePath ?? raw.workspace_path) === 'string'
                ? String(raw.workspacePath ?? raw.workspace_path)
                : null,
            permissionMode: String(raw.permissionMode ?? raw.permission_mode ?? 'controlled') as CatAgentRunRequest['permissionMode'],
            // P0D WP4 R1: reference-only passthrough; invalid/missing values are omitted.
            ...(runRefs.actsFor !== undefined ? { actsFor: runRefs.actsFor } : {}),
            ...(runRefs.sessionId !== undefined ? { sessionId: runRefs.sessionId } : {}),
            allowedTools: Array.isArray(raw.allowedTools ?? raw.allowed_tools)
              ? ((raw.allowedTools ?? raw.allowed_tools) as unknown[]).filter((x): x is string => typeof x === 'string')
              : undefined,
            allowedMcpTools: runPolicy.allowedMcpTools,
            allowedSkills: runPolicy.allowedSkills,
            history: Array.isArray(raw.history)
              ? (raw.history as CatAgentRunRequest['history'])
              : [],
            prompt: typeof raw.prompt === 'string' ? raw.prompt : undefined,
            provider: typeof raw.provider === 'string' ? raw.provider : null,
            model: typeof raw.model === 'string' ? raw.model : null,
            effort: typeof raw.effort === 'string' ? raw.effort : null,
            sessionScope:
              typeof (raw.sessionScope ?? raw.session_scope) === 'string'
                ? String(raw.sessionScope ?? raw.session_scope)
                : undefined,
          }
          res.writeHead(200, {
            'content-type': 'application/x-ndjson; charset=utf-8',
            'cache-control': 'no-cache',
          })
          let finished = false
          res.on('close', () => {
            if (!finished && !res.writableEnded) {
              void agentHostRunner.cancelRun(runId).catch(() => undefined)
            }
          })
          void agentHostRunner
            .startRun(runReq, ev => {
              if (!finished && !res.writableEnded) {
                res.write(`${JSON.stringify(ev)}\n`)
              }
            })
            .then(result => {
              finished = true
              if (!res.writableEnded) {
                res.write(`${JSON.stringify({ type: 'result', ...result })}\n`)
                res.end()
              }
            })
            .catch((error: unknown) => {
              finished = true
              if (!res.writableEnded) {
                res.write(
                  `${JSON.stringify({ type: 'result', status: 'failed', text: '', error: errorMessage(error) })}\n`
                )
                res.end()
              }
            })
          return
        }
        if (requestUrl === AGENT_RUN_CANCEL_PATH && agentHostRunner) {
          const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>
          const runId = String(raw.runId ?? raw.run_id ?? '').trim()
          if (!runId) {
            res.writeHead(400, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: { code: 'invalid_request', message: 'run_id is required' } }))
            return
          }
          void agentHostRunner
            .cancelRun(runId)
            .then(cancelled => {
              if (!res.writableEnded) {
                res.writeHead(200, { 'content-type': 'application/json' })
                res.end(JSON.stringify({ ok: true, cancelled }))
              }
            })
            .catch((error: unknown) => {
              if (!res.writableEnded) {
                res.writeHead(500, { 'content-type': 'application/json' })
                res.end(JSON.stringify({ error: { code: 'agent_run_cancel_error', message: errorMessage(error) } }))
              }
            })
          return
        }
        if (requestUrl === TOOL_CATALOG_PATH && effectiveBroker) {
          const catalogPayload =
            payload && typeof payload === 'object' && !Array.isArray(payload)
              ? (payload as { permission_mode?: unknown; workspacePath?: unknown })
              : {}
          const permissionMode =
            typeof catalogPayload.permission_mode === 'string'
              ? catalogPayload.permission_mode
              : undefined
          const parsedWorkspace = parseCatsCatalogWorkspacePath(catalogPayload.workspacePath)
          if (!parsedWorkspace.valid) {
            res.writeHead(400, { 'content-type': 'application/json' })
            res.end(
              JSON.stringify({
                error: {
                  code: 'invalid_workspace_path',
                  message: 'workspacePath must be an absolute path without control characters',
                  status: 400,
                },
              })
            )
            return
          }
          const workspacePath = parsedWorkspace.workspacePath
          const listTools = effectiveBroker.listMcpTools as unknown as (
            permissionMode?: string,
            workspacePath?: string
          ) => ReturnType<CatsToolBroker['listMcpTools']>
          const toolsPromise = workspacePath
            ? listTools.call(effectiveBroker, permissionMode, workspacePath)
            : effectiveBroker.listMcpTools(permissionMode)
          const skillsPromise: Promise<CatsSkillCatalogEntry[]> = effectiveSkillCatalogBridge
            ? Promise.resolve()
                .then(() => (workspacePath ? effectiveSkillCatalogBridge.listSkills(workspacePath) : effectiveSkillCatalogBridge.listSkills()))
                .then(normalizeCatsSkillCatalog)
                .catch(() => [])
            : Promise.resolve([])
          Promise.all([toolsPromise, skillsPromise])
            .then(([tools, skills]) => {
              if (!res.writableEnded) {
                res.writeHead(200, { 'content-type': 'application/json' })
                res.end(JSON.stringify({ tools, skills }))
              }
            })
            .catch((error: unknown) => {
              if (!res.writableEnded) {
                res.writeHead(500, { 'content-type': 'application/json' })
                res.end(
                  JSON.stringify({
                    error: { code: 'tool_catalog_error', message: errorMessage(error) },
                  })
                )
              }
            })
          return
        }
        if (!effectiveBroker) {
          res.writeHead(404, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { code: 'not_found', message: 'not found' } }))
          return
        }
        void effectiveBroker
          .execute(payload as CatsToolRequest)
          .then(result => {
            if (!res.writableEnded) {
              res.writeHead(200, { 'content-type': 'application/json' })
              res.end(JSON.stringify(result))
            }
          })
          .catch((error: unknown) => {
            if (!res.writableEnded) {
              res.writeHead(500, { 'content-type': 'application/json' })
              res.end(
                JSON.stringify({
                  error: { code: 'tool_rpc_error', message: errorMessage(error) },
                })
              )
            }
          })
      })
    })

    return new Promise<boolean>((resolve, reject) => {
      let settled = false
      const onListenError = (error: unknown): void => {
        if (settled) return
        settled = true
        reject(error)
      }
      server.once('error', onListenError)
      server.listen(0, '127.0.0.1', () => {
        if (settled) return
        settled = true
        server.removeListener('error', onListenError)
        // J2AP/J2AI-08: stop()/a newer start superseded this pending bind; never
        // write tokens/URLs/status or spawn a child after stop().
        if (generation !== this.startGeneration || this.stopping) {
          try {
            server.close()
          } catch {
            // best effort
          }
          resolve(false)
          return
        }
        const address = server.address()
        if (!address || typeof address === 'string') {
          try {
            server.close()
          } catch {
            // best effort
          }
          reject(new Error('failed to bind loopback tool RPC server'))
          return
        }
        this.toolRpcServer = server
        this.toolRpcToken = toolToken
        this.agentRunToken = agentToken
        if (effectiveBroker) {
          this.toolRpcUrl = `http://127.0.0.1:${address.port}${TOOL_RPC_PATH}`
          this.toolCatalogUrl = `http://127.0.0.1:${address.port}${TOOL_CATALOG_PATH}`
        } else {
          this.toolRpcUrl = null
          this.toolCatalogUrl = null
        }
        if (agentHostRunner) {
          this.agentRunUrl = `http://127.0.0.1:${address.port}${AGENT_RUN_PATH}`
          this.agentRunCancelUrl = `http://127.0.0.1:${address.port}${AGENT_RUN_CANCEL_PATH}`
        } else {
          this.agentRunUrl = null
          this.agentRunCancelUrl = null
        }
        resolve(true)
      })
    })
  }

  private stopToolRpcServer(): void {
    const server = this.toolRpcServer
    this.toolRpcServer = null
    this.toolRpcUrl = null
    this.toolCatalogUrl = null
    this.agentRunUrl = null
    this.agentRunCancelUrl = null
    this.toolRpcToken = null
    this.agentRunToken = null
    if (server) {
      try {
        server.close()
      } catch {
        // best effort
      }
    }
  }

  private startInternal(): Promise<CatsBridgeStatus> {
    this.stopping = false
    const generation = ++this.startGeneration
    // A fresh start supersedes any pending backoff timer / stale stability timer.
    this.clearRestartTimers()
    this.readySince = null
    this.status = { state: 'starting' }
    if (this.opts.toolBroker || this.opts.agentHostRunner) {
      // J2Y/NEW-01: legacy toolBroker is standalone-only. With agentHostRunner,
      // pass no broker/catalog bridge so only /internal/cats/agent-run* routes exist.
      const toolBroker = this.opts.agentHostRunner ? undefined : this.opts.toolBroker
      const skillCatalogBridge = this.opts.agentHostRunner ? undefined : this.opts.skillCatalogBridge
      return this.startToolRpcServer(toolBroker, this.opts.agentHostRunner, skillCatalogBridge, generation)
        .then(started => {
          if (started === false || generation !== this.startGeneration || this.stopping) return this.getStatus()
          return this.spawnSidecar(generation)
        })
        .catch((error: unknown) => {
          // A superseded/stopped start must not clobber the newer generation.
          if (generation !== this.startGeneration || this.stopping) return this.getStatus()
          this.stopToolRpcServer()
          const message = `failed to start cats tool RPC server: ${errorMessage(error)}`
          this.status = { state: 'error', error: message }
          return this.getStatus()
        })
    }
    return this.spawnSidecar(generation)
  }

  private spawnSidecar(generation = this.startGeneration): Promise<CatsBridgeStatus> {
    if (this.stopping || generation !== this.startGeneration) return Promise.resolve(this.getStatus())
    let env: NodeJS.ProcessEnv
    try {
      env = this.buildSpawnEnv()
    } catch (error) {
      if (generation !== this.startGeneration || this.stopping) return Promise.resolve(this.getStatus())
      const message = `failed to prepare cats sidecar environment: ${errorMessage(error)}`
      this.status = { state: 'error', error: message }
      return Promise.resolve(this.getStatus())
    }
    let child: CatsChildProcessLike
    try {
      child = this.opts.spawnFn(this.opts.pythonPath, [this.opts.scriptPath], {
        cwd: path.resolve(path.dirname(this.opts.scriptPath), '..'),
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      if (generation !== this.startGeneration || this.stopping) return Promise.resolve(this.getStatus())
      const message = `failed to spawn cats sidecar: ${errorMessage(error)} (python=${this.opts.pythonPath}, script=${this.opts.scriptPath}, source=${this.opts.runtimeSource})`
      this.status = { state: 'error', error: message }
      return Promise.resolve(this.getStatus())
    }
    if (generation !== this.startGeneration || this.stopping) {
      try {
        child.kill?.()
      } catch {
        // best effort
      }
      return Promise.resolve(this.getStatus())
    }

    this.child = child
    this.session = null
    this.opts.logger.info(`starting sidecar pid=${child.pid ?? 'unknown'} script=${this.opts.scriptPath}`)

    return new Promise<CatsBridgeStatus>(resolve => {
      let settled = false
      let stdoutBuffer = ''
      const finish = (status: CatsBridgeStatus): void => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        this.status = status
        resolve(this.getStatus())
      }

      const timeout = setTimeout(() => {
        if (settled) return
        if (this.stopping || generation !== this.startGeneration || this.child !== child) {
          finish({ state: 'stopped' })
          return
        }
        this.opts.logger.error(`startup timed out after ${this.opts.startupTimeoutMs}ms`)
        try {
          child.kill?.()
        } catch {
          // best effort
        }
        finish({ state: 'error', error: `cats sidecar startup timed out after ${this.opts.startupTimeoutMs}ms` })
      }, this.opts.startupTimeoutMs)
      if (typeof timeout === 'object' && timeout !== null && 'unref' in timeout) {
        ;(timeout as { unref?: () => void }).unref?.()
      }

      const onReady = (port: number): void => {
        if (settled) return
        if (this.stopping || generation !== this.startGeneration || this.child !== child) {
          try {
            child.kill?.()
          } catch {
            // best effort
          }
          finish({ state: 'stopped' })
          return
        }
        const baseUrl = `http://127.0.0.1:${port}`
        void this.refreshSession(baseUrl)
          .then(() => {
            if (settled) return
            if (this.stopping || generation !== this.startGeneration || this.child !== child) {
              try {
                child.kill?.()
              } catch {
                // best effort
              }
              finish({ state: 'stopped' })
              return
            }
            this.opts.logger.info(`ready on 127.0.0.1:${port}`)
            this.readySince = Date.now()
            this.scheduleStabilityReset()
            finish({ state: 'ready', port, baseUrl })
          })
          .catch((error: unknown) => {
            if (settled) return
            if (this.stopping || generation !== this.startGeneration || this.child !== child) {
              finish({ state: 'stopped' })
              return
            }
            this.opts.logger.error(`auth session bootstrap failed: ${errorMessage(error)}`)
            try {
              child.kill?.()
            } catch {
              // best effort
            }
            if (this.child === child) this.child = null
            this.readySince = null
            this.clearStabilityTimer()
            finish({ state: 'error', error: errorMessage(error) })
          })
      }

      child.stdout?.on('data', (chunk: Buffer | string) => {
        stdoutBuffer += chunk.toString()
        let newlineIndex = stdoutBuffer.indexOf('\n')
        while (newlineIndex >= 0) {
          const line = stdoutBuffer.slice(0, newlineIndex).trim()
          stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1)
          newlineIndex = stdoutBuffer.indexOf('\n')
          if (!line) continue
          try {
            const parsed = JSON.parse(line) as { event?: string; port?: number }
            if (parsed && parsed.event === 'cats_ready' && typeof parsed.port === 'number' && parsed.port > 0 && parsed.port < 65536) {
              onReady(parsed.port)
            }
          } catch {
            // Non-protocol stdout chatter is ignored; the ready line is JSON.
          }
        }
      })

      child.stderr?.on('data', (chunk: Buffer | string) => {
        const text = chunk.toString().trim()
        if (text) this.opts.logger.warn(`stderr: ${text}`)
      })

      child.on('error', (error: unknown) => {
        // Ignore errors from a previous generation that was already replaced.
        if (this.child !== null && this.child !== child) return
        if (this.child === child) this.child = null
        this.readySince = null
        this.clearStabilityTimer()
        this.opts.logger.error(`process error: ${errorMessage(error)}`)
        if (this.stopping) finish({ state: 'stopped' })
        else finish({ state: 'error', error: `cats sidecar process error: ${errorMessage(error)}` })
      })

      child.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
        // A newer child has already replaced this one (e.g. stop() followed by a
        // manual start): a stale exit from the previous generation must never
        // clobber the current child's status or arm a restart.
        if (this.child !== null && this.child !== child) return
        if (this.child === child) this.child = null
        this.session = null
        const exitNow = Date.now()
        const readyForMs = this.readySince === null ? null : exitNow - this.readySince
        this.readySince = null
        this.clearStabilityTimer()
        const detail = `cats sidecar exited (code=${code === null ? 'null' : code}${signal ? `, signal=${signal}` : ''})`
        if (!settled) {
          if (this.stopping) finish({ state: 'stopped' })
          else {
            this.opts.logger.error(detail)
            finish({ state: 'error', error: detail })
            // Crashed while still starting: same backoff / crash-loop policy.
            this.handleUnexpectedExit(code, signal, detail, readyForMs, exitNow)
          }
          return
        }
        if (this.stopping) return
        if (this.status.state === 'ready') {
          this.opts.logger.error(detail)
          this.status = { state: 'error', error: detail }
          this.failAllSse('cats_sidecar_exited')
          this.handleUnexpectedExit(code, signal, detail, readyForMs, exitNow)
        }
      })
    })
  }

  private failAllSse(message: string): void {
    for (const [subId, sub] of [...this.sseSubs.entries()]) {
      this.sseSubs.delete(subId)
      if (!sub.closed) {
        sub.closed = true
        this.dispatchSseError(subId, sub, message)
      }
      try {
        sub.controller.abort()
      } catch {
        // best effort
      }
    }
  }

  async stop(): Promise<void> {
    this.stopping = true
    this.startGeneration += 1
    // Batch B3: cancel any pending backoff / stability timers and reset the
    // crash supervisor so an intentional stop never triggers an auto-restart.
    this.clearRestartTimers()
    this.readySince = null
    this.restartHalted = false
    this.restartAttempts = 0
    this.restartWindowStartedAt = null
    for (const subId of [...this.sseSubs.keys()]) this.closeSseInternal(subId)
    this.session = null
    this.stopToolRpcServer()
    const child = this.child
    this.child = null
    if (child?.pid) {
      try {
        await this.opts.killTreeFn(child.pid)
      } catch (error) {
        this.opts.logger.warn(`killTree failed: ${errorMessage(error)}`)
      }
    }
    try {
      child?.kill?.()
    } catch {
      // best effort
    }
    this.status = { state: 'stopped' }
  }

  /** Batch B3: teardown entry point; equivalent to stop() and clears all timers. */
  async dispose(): Promise<void> {
    await this.stop()
  }

  // -------------------------------------------------------------------------
  // Session (stays inside the main process)
  // -------------------------------------------------------------------------
  private async refreshSession(baseUrl: string): Promise<void> {
    let response: Response
    try {
      response = await this.opts.fetchFn(`${baseUrl}${API_PREFIX}/auth/session`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          origin: this.opts.origin,
        },
        body: JSON.stringify({ issuer: SESSION_ISSUER }),
        signal: AbortSignal.timeout(this.opts.requestTimeoutMs),
      })
    } catch (error) {
      throw new Error(`cats auth session request failed: ${errorMessage(error)}`)
    }
    if (!response.ok) {
      throw new Error(`cats auth session failed (HTTP ${response.status})`)
    }
    let payload: any
    try {
      payload = await response.json()
    } catch {
      throw new Error('cats auth session returned invalid JSON')
    }
    const token = typeof payload?.token === 'string' ? payload.token : ''
    const csrf =
      typeof payload?.csrf_token === 'string'
        ? payload.csrf_token
        : typeof payload?.csrf === 'string'
          ? payload.csrf
          : typeof payload?.session?.csrf_token === 'string'
            ? payload.session.csrf_token
            : ''
    if (!token || !csrf) {
      throw new Error('cats auth session response missing token or CSRF token')
    }
    this.session = { token, csrf }
  }

  // -------------------------------------------------------------------------
  // Request bridge
  // -------------------------------------------------------------------------
  async request(req: CatsBridgeRequest): Promise<CatsBridgeResponse> {
    if (!req || typeof req !== 'object') {
      return { ok: false, status: 400, error: { code: 'invalid_request', message: 'request must be an object' } }
    }
    const method = String(req.method || '').toUpperCase()
    if (!ALLOWED_METHODS.has(method)) {
      return { ok: false, status: 400, error: { code: 'invalid_request', message: `unsupported method: ${method}` } }
    }
    if (!isValidCatsPath(req.path)) {
      return { ok: false, status: 400, error: { code: 'invalid_request', message: 'path must target /api/cats' } }
    }

    let status = this.status
    if (status.state !== 'ready') status = await this.ensureStarted()
    if (status.state !== 'ready' || !status.baseUrl) {
      return {
        ok: false,
        status: 503,
        error: {
          code: status.state === 'starting' ? 'cats_sidecar_starting' : 'cats_sidecar_unavailable',
          message: status.error || 'Cats sidecar is not ready',
        },
      }
    }
    const baseUrl = status.baseUrl
    try {
      const first = await this.sendOnce(req, method as CatsHttpMethod, baseUrl)
      if (first.status === 401) {
        await this.refreshSession(baseUrl)
        return await this.sendOnce(req, method as CatsHttpMethod, baseUrl)
      }
      return first
    } catch (error) {
      return {
        ok: false,
        status: 503,
        error: { code: 'cats_sidecar_unavailable', message: errorMessage(error) },
      }
    }
  }

  /**
   * Batch REL-2: fetch unmasked Feishu connector configs for the main-process
   * official-SDK WSClient service. The internal header is added after
   * `buildHeaders` (renderer requests cannot supply it).
   */
  async getFeishuWsConfigs(): Promise<CatsBridgeResponse> {
    let status = this.status
    if (status.state !== 'ready') status = await this.ensureStarted()
    if (status.state !== 'ready' || !status.baseUrl) {
      return {
        ok: false,
        status: 503,
        error: {
          code: status.state === 'starting' ? 'cats_sidecar_starting' : 'cats_sidecar_unavailable',
          message: status.error || 'Cats sidecar is not ready',
        },
      }
    }
    const baseUrl = status.baseUrl
    const req: CatsBridgeRequest = { method: 'GET', path: '/api/cats/feishu-ws/configs' }
    try {
      const first = await this.sendOnce(req, 'GET', baseUrl, {
        'X-Cats-Internal-Feishu-Ws': '1',
      })
      if (first.status === 401) {
        await this.refreshSession(baseUrl)
        return await this.sendOnce(req, 'GET', baseUrl, {
          'X-Cats-Internal-Feishu-Ws': '1',
        })
      }
      return first
    } catch (error) {
      return {
        ok: false,
        status: 503,
        error: { code: 'cats_sidecar_unavailable', message: errorMessage(error) },
      }
    }
  }

  /** Batch REL-2b R3: hand a verified WS inbound message to the sidecar wake queue.
   * The internal header is injected after buildHeaders (renderer cannot set it),
   * matching getFeishuWsConfigs so the sidecar rejects forged renderer posts.
   */
  async pushFeishuWsEvent(
    catId: string,
    payload: Record<string, unknown>
  ): Promise<CatsBridgeResponse> {
    const id = typeof catId === 'string' ? catId.trim() : ''
    if (!id) {
      return {
        ok: false,
        status: 400,
        error: { code: 'invalid_cat_id', message: 'catId is required' },
      }
    }
    let status = this.status
    if (status.state !== 'ready') status = await this.ensureStarted()
    if (status.state !== 'ready' || !status.baseUrl) {
      return {
        ok: false,
        status: 503,
        error: {
          code: status.state === 'starting' ? 'cats_sidecar_starting' : 'cats_sidecar_unavailable',
          message: status.error || 'Cats sidecar is not ready',
        },
      }
    }
    const baseUrl = status.baseUrl
    const req: CatsBridgeRequest = {
      method: 'POST',
      path: `/api/cats/${encodeURIComponent(id)}/connectors/feishu/ws-event`,
      body: payload,
    }
    try {
      const first = await this.sendOnce(req, 'POST', baseUrl, {
        'X-Cats-Internal-Feishu-Ws': '1',
      })
      if (first.status === 401) {
        await this.refreshSession(baseUrl)
        return await this.sendOnce(req, 'POST', baseUrl, {
          'X-Cats-Internal-Feishu-Ws': '1',
        })
      }
      return first
    } catch (error) {
      return {
        ok: false,
        status: 503,
        error: { code: 'cats_sidecar_unavailable', message: errorMessage(error) },
      }
    }
  }

  /**
   * Internal Cat Mail call used by the AgentHost ask_cat/handoff_cat/reply_cat
   * executors. Reuses the manager session auth/CSRF headers and injects the
   * trusted per-execution cat_id/run_id context supplied by the host runner.
   */
  async callMail(
    action: string,
    params: Record<string, unknown>,
    context: { catId?: string; runId?: string } = {}
  ): Promise<CatsBridgeResponse> {
    const catId = typeof context.catId === 'string' ? context.catId.trim() : ''
    if (!catId) {
      return {
        ok: false,
        status: 400,
        error: { code: 'invalid_cat_mail_context', message: 'catId is required for Cat Mail calls' }
      }
    }
    const runId = typeof context.runId === 'string' && context.runId.trim() ? context.runId.trim() : undefined
    const headers: Record<string, string> = { 'X-Cats-Call-Cat-Id': catId }
    if (runId) headers['X-Cats-Call-Run-Id'] = runId
    if (action === 'send') {
      const body: Record<string, unknown> = {
        from_cat_id: catId,
        to_cat_id: params.to_cat_id,
        kind: params.kind,
        subject: params.subject,
        body: params.body,
      }
      if (runId) body.from_run_id = runId
      if (params.hop_count !== undefined) body.hop_count = params.hop_count
      if (typeof params.reply_to_mail_id === 'string' && params.reply_to_mail_id.trim()) {
        body.reply_to_mail_id = params.reply_to_mail_id.trim()
      }
      return this.request({ method: 'POST', path: '/api/cats/mail/send', headers, body })
    }
    if (action === 'reply') {
      return this.request({
        method: 'POST',
        path: '/api/cats/mail/reply',
        headers,
        body: {
          mail_id: params.mail_id,
          from_cat_id: catId,
          body: params.body,
        },
      })
    }
    if (action === 'inbox') {
      return this.request({
        method: 'GET',
        path: `/api/cats/mail/inbox?cat_id=${encodeURIComponent(catId)}`,
        headers,
      })
    }
    return {
      ok: false,
      status: 400,
      error: { code: 'invalid_mail_action', message: `unsupported Cat Mail action: ${action}` },
    }
  }

  /**
   * Internal Cat connector/automation call used by the AgentHost O2 tools.
   * Reuses the manager session auth/CSRF headers and injects per-execution cat/run context.
   */
  async callConnectorTool(
    action: string,
    params: Record<string, unknown>,
    context: { catId?: string; runId?: string } = {}
  ): Promise<CatsBridgeResponse> {
    const catId = typeof context.catId === 'string' ? context.catId.trim() : ''
    if (!catId) {
      return {
        ok: false,
        status: 400,
        error: {
          code: 'invalid_cat_connector_context',
          message: 'catId is required for Cat connector calls',
        },
      }
    }
    const runId =
      typeof context.runId === 'string' && context.runId.trim() ? context.runId.trim() : undefined
    const headers: Record<string, string> = { 'X-Cats-Call-Cat-Id': catId }
    if (runId) headers['X-Cats-Call-Run-Id'] = runId
    const base = `/api/cats/${encodeURIComponent(catId)}`
    if (action === 'feishu_send') {
      return this.request({
        method: 'POST',
        path: `${base}/connectors/feishu/send`,
        headers,
        body: { title: params.title, content: params.content },
      })
    }
    if (action === 'qq_mail_send') {
      return this.request({
        method: 'POST',
        path: `${base}/connectors/qq_mail/send`,
        headers,
        body: { to: params.to, subject: params.subject, body: params.body },
      })
    }
    // G3 Cat collaboration tools: reuse the trusted per-execution cat identity header.
    if (action === 'list_cat_mail') {
      return this.request({
        method: 'GET',
        path: `/api/cats/mail/inbox?cat_id=${encodeURIComponent(catId)}`,
        headers,
      })
    }
    if (action === 'list_my_handoff_items') {
      return this.request({
        method: 'GET',
        path: `/api/cats/handoff/items?assignee=${encodeURIComponent(catId)}`,
        headers,
      })
    }
    if (action === 'complete_handoff_item') {
      const itemUid = typeof params.item_uid === 'string' ? params.item_uid.trim() : ''
      if (!itemUid) {
        return {
          ok: false,
          status: 400,
          error: {
            code: 'invalid_item_uid',
            message: 'item_uid is required for complete_handoff_item',
          },
        }
      }
      const body: Record<string, unknown> = {}
      if (params.expected_version !== undefined) {
        body.expected_version = params.expected_version
      }
      if (params.reason !== undefined) body.reason = params.reason
      return this.request({
        method: 'POST',
        path: `/api/cats/handoff/items/${encodeURIComponent(itemUid)}/cat-complete`,
        headers,
        body,
      })
    }
    if (action === 'todo_get') {
      return this.request({
        method: 'GET',
        path: '/api/cats/todos',
        headers,
      })
    }
    if (action === 'cat_todo_write') {
      if (!Array.isArray(params.todos)) {
        return {
          ok: false,
          status: 400,
          error: {
            code: 'invalid_todos',
            message: 'todos must be an array for cat_todo_write',
          },
        }
      }
      return this.request({
        method: 'PUT',
        path: '/api/cats/todos',
        headers,
        body: { todos: params.todos },
      })
    }
    if (action === 'automation_list') {
      return this.request({ method: 'GET', path: `${base}/automations`, headers })
    }
    if (action === 'automation_create') {
      return this.request({
        method: 'POST',
        path: `${base}/automations`,
        headers,
        body: {
          name: params.name,
          schedule_expr: params.schedule_expr,
          prompt: params.prompt,
        },
      })
    }
    if (action === 'automation_toggle') {
      const automationId =
        typeof params.automation_id === 'string' ? params.automation_id.trim() : ''
      if (!automationId) {
        return {
          ok: false,
          status: 400,
          error: {
            code: 'invalid_automation_id',
            message: 'automation_id is required for automation_toggle',
          },
        }
      }
      if (typeof params.enabled !== 'boolean') {
        return {
          ok: false,
          status: 400,
          error: {
            code: 'invalid_enabled',
            message: 'enabled must be a strict boolean for automation_toggle',
          },
        }
      }
      return this.request({
        method: 'PATCH',
        path: `${base}/automations/${encodeURIComponent(automationId)}`,
        headers,
        body: { enabled: params.enabled },
      })
    }
    return {
      ok: false,
      status: 400,
      error: {
        code: 'invalid_connector_action',
        message: `unsupported Cat connector action: ${action}`,
      },
    }
  }

  private buildHeaders(
    callerHeaders: Record<string, string> | undefined,
    session: CatsSession,
    method: string,
    hasBody: boolean
  ): Record<string, string> {
    const headers: Record<string, string> = {}
    if (callerHeaders && typeof callerHeaders === 'object') {
      for (const [key, value] of Object.entries(callerHeaders)) {
        if (typeof value !== 'string') continue
        if (RESERVED_HEADERS.has(key.toLowerCase())) continue
        headers[key] = value
      }
    }
    headers['Authorization'] = `Bearer ${session.token}`
    headers['Origin'] = this.opts.origin
    if (method !== 'GET' && method !== 'HEAD') headers['X-Cats-CSRF'] = session.csrf
    if (hasBody && !Object.keys(headers).some(key => key.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = 'application/json'
    }
    if (!Object.keys(headers).some(key => key.toLowerCase() === 'accept')) headers['Accept'] = 'application/json'
    return headers
  }

  private async sendOnce(
    req: CatsBridgeRequest,
    method: CatsHttpMethod,
    baseUrl: string,
    internalHeaders?: Record<string, string>
  ): Promise<CatsBridgeResponse> {
    if (!this.session) await this.refreshSession(baseUrl)
    const session = this.session
    if (!session) throw new Error('cats session unavailable')
    const hasBody = req.body !== undefined && method !== 'GET'
    const headers = this.buildHeaders(req.headers, session, method, hasBody)
    if (internalHeaders) Object.assign(headers, internalHeaders)
    const timeoutSignal = AbortSignal.timeout(this.opts.requestTimeoutMs)
    const init: RequestInit = {
      method,
      headers,
      signal: req.signal ? combineAbortSignals(req.signal, timeoutSignal) : timeoutSignal,
    }
    if (hasBody) init.body = JSON.stringify(req.body)

    const response = await this.opts.fetchFn(`${baseUrl}${req.path}`, init)
    const contentType = response.headers?.get?.('content-type') ?? ''

    if (!response.ok) {
      const text = await response.text().catch(() => '')
      let parsed: any = undefined
      if (text) {
        try {
          parsed = JSON.parse(text)
        } catch {
          parsed = undefined
        }
      }
      const errorObj = parsed && typeof parsed === 'object' && parsed.error && typeof parsed.error === 'object' ? parsed.error : null
      const code = typeof errorObj?.code === 'string' ? errorObj.code : `http_${response.status}`
      const message =
        typeof errorObj?.message === 'string' && errorObj.message
          ? errorObj.message
          : response.statusText || `HTTP ${response.status}`
      const result: CatsBridgeResponse = { ok: false, status: response.status, contentType, error: { code, message } }
      if (parsed !== undefined) result.data = parsed
      return result
    }

    if (req.responseType === 'blob') {
      const buffer = Buffer.from(await response.arrayBuffer())
      return { ok: true, status: response.status, base64: buffer.toString('base64'), contentType }
    }

    const text = await response.text()
    let data: unknown = undefined
    if (text) {
      try {
        data = JSON.parse(text)
      } catch {
        data = text
      }
    }
    return { ok: true, status: response.status, data, contentType }
  }

  // -------------------------------------------------------------------------
  // SSE bridge
  // -------------------------------------------------------------------------
  async openSse(
    subId: string,
    params: CatsSseParams,
    sink: CatsSseSink
  ): Promise<{ ok: boolean; error?: string }> {
    if (typeof subId !== 'string' || !subId) return { ok: false, error: 'subId is required' }
    const catId = typeof params?.catId === 'string' ? params.catId.trim() : ''
    if (!catId) return { ok: false, error: 'catId is required' }
    if (!sink || typeof sink.send !== 'function') return { ok: false, error: 'webContents sink is required' }

    this.closeSseInternal(subId)
    let status = this.status
    if (status.state !== 'ready') status = await this.ensureStarted()
    if (status.state !== 'ready' || !status.baseUrl) {
      return { ok: false, error: status.error || 'Cats sidecar is not ready' }
    }
    const baseUrl = status.baseUrl
    const controller = new AbortController()
    const subscription: SseSubscription = { controller, sink, closed: false }
    this.sseSubs.set(subId, subscription)

    try {
      let response = await this.openSseStream(baseUrl, catId, params?.lastEventId, controller.signal)
      if (response.status === 401) {
        try {
          await response.body?.cancel()
        } catch {
          // best effort
        }
        await this.refreshSession(baseUrl)
        if (subscription.closed) return { ok: false, error: 'closed' }
        response = await this.openSseStream(baseUrl, catId, params?.lastEventId, controller.signal)
      }
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        let message = response.statusText || `HTTP ${response.status}`
        try {
          const parsed = JSON.parse(text)
          if (typeof parsed?.error?.message === 'string') message = parsed.error.message
        } catch {
          // keep status text
        }
        this.sseSubs.delete(subId)
        return { ok: false, error: message }
      }
      if (!response.body) {
        this.sseSubs.delete(subId)
        return { ok: false, error: 'cats_sse_no_body' }
      }
      void this.pumpSse(subId, subscription, response)
      return { ok: true }
    } catch (error) {
      this.sseSubs.delete(subId)
      return { ok: false, error: errorMessage(error) }
    }
  }

  private openSseStream(
    baseUrl: string,
    catId: string,
    lastEventId: string | undefined,
    signal: AbortSignal
  ): Promise<Response> {
    const session = this.session
    if (!session) return this.refreshSession(baseUrl).then(() => this.openSseStream(baseUrl, catId, lastEventId, signal))
    const headers: Record<string, string> = {
      Authorization: `Bearer ${session.token}`,
      Origin: this.opts.origin,
      Accept: 'text/event-stream',
      'Cache-Control': 'no-cache',
    }
    if (typeof lastEventId === 'string' && lastEventId) headers['Last-Event-ID'] = lastEventId
    const url = `${baseUrl}${API_PREFIX}/events?cat_id=${encodeURIComponent(catId)}`
    return this.opts.fetchFn(url, { method: 'GET', headers, signal })
  }

  private async pumpSse(subId: string, sub: SseSubscription, response: Response): Promise<void> {
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    const emitFrames = (): void => {
      for (;;) {
        const match = /\r?\n\r?\n/.exec(buffer)
        if (!match || match.index === undefined) return
        const rawFrame = buffer.slice(0, match.index)
        buffer = buffer.slice(match.index + match[0].length)
        const parsed = parseSseFrame(rawFrame)
        if (!parsed) continue
        if (sub.closed || this.sseSubs.get(subId) !== sub) return
        const payload: CatsSseEventPayload = {
          subId,
          ...(parsed.id ? { id: parsed.id } : {}),
          event: parsed.event,
          data: parsed.data,
        }
        this.dispatchSseEvent(sub, payload)
      }
    }
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (sub.closed) break
        buffer += decoder.decode(value, { stream: true })
        emitFrames()
      }
      buffer += decoder.decode()
      if (buffer.trim()) emitFrames()
      if (!sub.closed) this.dispatchSseError(subId, sub, 'cats_sse_stream_closed')
    } catch (error) {
      if (!sub.closed) this.dispatchSseError(subId, sub, errorMessage(error))
    } finally {
      sub.closed = true
      if (this.sseSubs.get(subId) === sub) this.sseSubs.delete(subId)
      try {
        reader.releaseLock()
      } catch {
        // stream already released
      }
    }
  }

  private dispatchSseEvent(sub: SseSubscription, payload: CatsSseEventPayload): void {
    if (sub.sink.isDestroyed?.()) return
    sub.sink.send(CATS_IPC.sseEvent, payload)
  }

  private dispatchSseError(subId: string, sub: SseSubscription, message: string): void {
    if (sub.sink.isDestroyed?.()) return
    const payload: CatsSseErrorPayload = { subId, error: message }
    sub.sink.send(CATS_IPC.sseError, payload)
  }

  closeSse(subId: string): Promise<void> {
    this.closeSseInternal(subId)
    return Promise.resolve()
  }

  private closeSseInternal(subId: string): void {
    const sub = this.sseSubs.get(subId)
    if (!sub) return
    this.sseSubs.delete(subId)
    sub.closed = true
    try {
      sub.controller.abort()
    } catch {
      // best effort
    }
  }
}