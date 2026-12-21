import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { UtilityProcess } from 'electron'
import type { HostInit, HostMessage, HostEventEnvelope, HostTidyDraftMessage } from '../../shared/agentHostProtocol'
import type { CronRun } from '../../shared/types'
import { HOST_PROTOCOL_VERSION, serializeHostError } from '../../shared/agentHostProtocol'
import * as documents from '../docx/docsBridge'
import { killProcessTree } from './killTree'

// electron's Node-side stub exports no utilityProcess; resolve lazily (same
// idiom as docsBridge) so this module stays importable in tests with an
// injected fork implementation. createRequire 而非裸 require：ESM 构建产物
// （package type: module）里裸 require 未定义/被重写，会得到 null。
import { createRequire } from 'node:module'
const electronModule: any = (() => {
  try {
    return createRequire(import.meta.url)('electron')
  } catch {
    return null
  }
})()

/** The only Electron API the supervisor needs; injectable for tests. */
export type HostFork = (entry: string, argv: string[], options: { serviceName: string; stdio: 'pipe'; env: NodeJS.ProcessEnv }) => UtilityProcess

/** The Main process owns transport and native capabilities; it never creates an Agent. */
export class AgentHostClient {
  private child?: UtilityProcess
  private epoch = ''
  private pending = new Map<string, { resolve(value: any): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>()
  private pids = new Set<number>()
  private active = new Map<string, string>()
  private stopping = false
  private restarts = 0
  private restartTimer?: ReturnType<typeof setTimeout>
  private testCrashTriggered = false
  private ready?: Promise<void>
  private startInFlight?: Promise<void>
  private started = false
  private unsubscribe?: () => void
  private documentQueues = new Map<string, Promise<unknown>>()
  private reverseRequests = new Map<string, Promise<{ result?: unknown; error?: ReturnType<typeof serializeHostError> }>>()
  private observers = new Set<(batch: HostEventEnvelope[]) => void>()
  subscribeEvents(observer: (batch: HostEventEnvelope[]) => void): () => void { this.observers.add(observer); return () => { this.observers.delete(observer) } }
  /** 自动化 run 状态推送（running/终态）；main 侧负责 renderer 转发与系统通知 */
  onCronRun?: (run: CronRun) => void
  /**
   * Wave 6A B-TIDY-BRIDGE: tidy-up turn draft published by the Agent Host.
   * Consumed only by main (sidecar tidy-up/draft compiler); never forwarded to
   * events/observers/renderer. Consumer errors are isolated from receive().
   */
  onTidyDraft?: (message: HostTidyDraftMessage) => void
  /** Cat Mail bridge: the Agent Host asks main to call sidecar /api/cats/mail/* with session auth. */
  catsMailBridge?: {
    call(action: string, payload: Record<string, unknown>): Promise<unknown>
  }
  /** Cat connector/automation bridge: calls sidecar connector + automation endpoints with session auth. */
  catsConnectorBridge?: {
    call(action: string, payload: Record<string, unknown>): Promise<unknown>
  }
  /** Browser tool bridge: the Agent Host asks main to drive Chrome/sidecar. */
  browserBridge?: {
    start(request: unknown): Promise<{ runId: string }>
    wait(runId: string, timeoutMs?: number): Promise<unknown>
    cancel(): Promise<boolean>
    state(): unknown
    executePlan(plan: unknown, approved: boolean): Promise<unknown>
  }
  constructor(private entry: string, private init: HostInit, private events: (batch: HostEventEnvelope[]) => void, private forkHost: HostFork = (entry, argv, options) => electronModule.utilityProcess.fork(entry, argv, options)) {}

  start(): Promise<void> {
    if (this.stopping) return Promise.reject(new Error('Agent Host supervisor is shutting down'))
    // A previous failed start can leave a child that never initialized; a
    // lazy retry (ensureStarted) must not fork a second host beside it.
    this.child?.kill()
    this.child = undefined
    this.epoch = randomUUID()
    this.reverseRequests.clear()
    const child = this.forkHost(this.entry, [], { serviceName: 'Nexus Agent Host', stdio: 'pipe', env: { ...process.env, NEXUS_HOST_EPOCH: this.epoch } })
    this.child = child
    child.stdout?.on('data', data => console.log('[Agent Host]', String(data).trimEnd()))
    child.stderr?.on('data', data => console.error('[Agent Host]', String(data).trimEnd()))
    child.on('message', (message: HostMessage) => { void this.receive(message, child) })
    child.on('exit', code => {
      if (this.child !== child) return
      this.child = undefined
      this.started = false
      for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(new Error(`Agent Host exited (${code})`)) }
      this.pending.clear()
      // Cleanup must never reject: an unhandled rejection here would sever the
      // crash-restart chain below (killTree hardening).
      const cleanup = Promise.all([...this.pids].map(pid => this.killTree(pid))).then(() => undefined, () => undefined)
      void cleanup.then(() => this.pids.clear())
      const interrupted: HostEventEnvelope[] = [...this.active].map(([sessionId, runId]) => ({ sessionId, runId, hostEpoch: this.epoch, seq: Number.MAX_SAFE_INTEGER, event: { type: 'status_change', status: 'error', message: 'Agent Host exited. This turn was interrupted.' } }))
      this.events(interrupted); for (const observer of this.observers) observer(interrupted)
      this.active.clear()
      if (!this.stopping && this.restarts++ < 3) void cleanup.then(() => {
        if (!this.stopping) this.restartTimer = setTimeout(() => { if (!this.stopping) void this.start().catch(console.error) }, 500 * this.restarts)
      })
    })
    this.started = false
    this.ready = new Promise<void>((resolve, reject) => {
      child.once('spawn', () => {
        this.request('init', this.init).then(() => resolve(), reject)
      })
      child.once('exit', () => reject(new Error('Agent Host exited before initialization')))
    })
    this.ready.then(() => { this.started = true }, () => { this.started = false })
    this.unsubscribe?.()
    this.unsubscribe = documents.subscribeDocumentCapabilitiesSnapshot(snapshot => { void this.call('desktop.snapshot', snapshot).catch(() => undefined) })
    return this.ready.then(async () => { await this.request('desktop.snapshot', documents.getDocumentCapabilitiesSnapshot()) })
  }
  async call<T = any>(method: string, params?: unknown): Promise<T> {
    await this.ready
    const result = await this.request<T>(method, params)
    // A restarted Host must receive the last successfully saved desktop config.
    if (method === 'config.update') this.init.providerConfig = params as HostInit['providerConfig']
    return result
  }
  /**
   * Lazy recovery for a failed or never-attempted start (e.g. a stale build
   * missing agent-host.js): the next user action retries once. Concurrent
   * callers share one attempt; the crash-restart budget is unaffected.
   */
  /** Read-only shutdown state, used by IPC guards to avoid noisy errors during app teardown. */
  isStopping(): boolean { return this.stopping }
  async ensureStarted(): Promise<void> {
    if (this.stopping) throw new Error('Agent Host supervisor is shutting down')
    if (this.startInFlight) return this.startInFlight
    if (this.child && this.started) {
      await this.ready
      return
    }
    this.startInFlight = this.start().finally(() => { this.startInFlight = undefined })
    return this.startInFlight
  }
  private request<T = any>(method: string, params?: unknown): Promise<T> {
    if (!this.child) return Promise.reject(new Error('Agent Host unavailable'))
    const requestId = randomUUID()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(requestId); reject(new Error(`Agent Host request timed out: ${method}`)) }, method === 'shutdown' || method === 'abort' ? 65000 : 30000)
      this.pending.set(requestId, { resolve, reject, timer })
      const context = params as { sessionId?: string; runId?: string } | undefined
      this.child!.postMessage({ type: 'request', protocolVersion: HOST_PROTOCOL_VERSION, hostEpoch: this.epoch, requestId, method, params, sessionId: context?.sessionId, runId: context?.runId })
    })
  }
  private async receive(message: HostMessage, child: UtilityProcess): Promise<void> {
    if (child !== this.child || message.hostEpoch !== this.epoch) return
    if (message.type === 'response') {
      const item = this.pending.get(message.requestId)
      if (!item) return
      clearTimeout(item.timer); this.pending.delete(message.requestId)
      if (message.error) item.reject(Object.assign(new Error(message.error.message), message.error))
      else item.resolve(message.result)
    } else if (message.type === 'events') {
      for (const item of message.batch) {
        if (item.event.type === 'turn_started') this.active.set(item.sessionId, item.event.runId)
        if (item.event.type === 'status_change' && ['completed', 'error', 'idle'].includes(item.event.status)) {
          if (!item.runId || this.active.get(item.sessionId) === item.runId) this.active.delete(item.sessionId)
        }
      }
      this.events(message.batch)
      for (const observer of this.observers) observer(message.batch)
    } else if (message.type === 'process') {
      if (message.action === 'spawn') this.pids.add(message.pid); else this.pids.delete(message.pid)
    } else if (message.type === 'cron-run') {
      this.onCronRun?.(message.run)
      // Test-only crash seam: kill the utility host after the first durable
      // running record is published so restart E2E exercises real recovery.
      if (!this.testCrashTriggered && process.env.NEXUS_TEST_CRASH_HOST_ON_CRON_RUNNING === '1' && message.run.status === 'running') {
        this.testCrashTriggered = true
        setTimeout(() => { if (child === this.child) child.kill() }, 25)
      }
    } else if (message.type === 'tidy-draft') {
      // Only the dedicated callback sees tidy drafts: they must not reach
      // events/observers (renderer agent:event-batch) and a throwing consumer
      // must not block later response/events messages in this receive loop.
      try { this.onTidyDraft?.(message) } catch { /* isolated */ }
    } else if (message.type === 'request') {
      const cached = this.reverseRequests.get(message.requestId)
      if (cached) {
        const response = await cached
        if (child === this.child) child.postMessage({ type: 'response', hostEpoch: this.epoch, requestId: message.requestId, ...response })
        return
      }
      const operation = this.executeDesktop(message, child)
      this.reverseRequests.set(message.requestId, operation)
      if (this.reverseRequests.size > 1000) this.reverseRequests.delete(this.reverseRequests.keys().next().value!)
      const response = await operation
      if (child === this.child) child.postMessage({ type: 'response', hostEpoch: this.epoch, requestId: message.requestId, ...response })
    }
  }
  private async executeDesktop(message: Extract<HostMessage, { type: 'request' }>, child: UtilityProcess): Promise<{ result?: unknown; error?: ReturnType<typeof serializeHostError> }> {
      try {
        const p = message.params as any
        let result: unknown
        switch (message.method) {
          case 'desktop.command': result = await documents.runDocsCommand(p.command, p.payload, p.targetWcId); break
          case 'desktop.pathCommand': {
            const canonical = await realpath(resolve(p.docPath)).catch(() => resolve(p.docPath))
            const key = process.platform === 'win32' ? canonical.toLowerCase() : canonical
            const previous = this.documentQueues.get(key) ?? Promise.resolve()
            const current = previous.catch(() => undefined).then(() => {
              if (child !== this.child) throw new Error('Host epoch changed before document invocation')
              return documents.runDocsCommandForPath(p.command, p.docPath, p.payload)
            })
            this.documentQueues.set(key, current)
            try { result = await current } finally { if (this.documentQueues.get(key) === current) this.documentQueues.delete(key) }
            break
          }
          case 'cats.mail': {
            const bridge = this.catsMailBridge
            if (!bridge) throw new Error('Cats mail bridge unavailable')
            const action = String(p?.action ?? '')
            result = await bridge.call(action, p && typeof p === 'object' ? p : {})
            break
          }
          case 'cats.connector': {
            const bridge = this.catsConnectorBridge
            if (!bridge) throw new Error('Cats connector bridge unavailable')
            const action = String(p?.action ?? '')
            result = await bridge.call(action, p && typeof p === 'object' ? p : {})
            break
          }
          case 'desktop.focus': result = documents.notifyFocusWordDoc(p.filePath); break
          case 'desktop.changed': result = documents.notifyWordFileChanged(p.filePath); break
          case 'browser.command': {
            const bridge = this.browserBridge
            if (!bridge) throw new Error('Browser host unavailable')
            const command = String(p.command ?? '')
            if (command === 'start') result = await bridge.start(p.payload)
            else if (command === 'wait') result = await bridge.wait(String(p.payload?.runId ?? ''), p.payload?.timeoutMs)
            else if (command === 'cancel') result = await bridge.cancel()
            else if (command === 'state') result = bridge.state()
            else if (command === 'executePlan') result = await bridge.executePlan(p.payload?.plan, Boolean(p.payload?.approved))
            else throw new Error(`Unknown browser command: ${command}`)
            break
          }
          default: throw new Error('Unknown desktop capability')
        }
        return { result }
      } catch (error) { return { error: serializeHostError(error) } }
  }
  private killTree(pid: number): Promise<void> {
    // Never-rejecting, cross-platform tree kill (CIM walk on win32, tree-kill
    // package on POSIX — upstream parity); see killTree.ts.
    return killProcessTree(pid)
  }
  async forceStop(): Promise<void> {
    this.stopping = true
    clearTimeout(this.restartTimer)
    await Promise.all([...this.pids].map(pid => this.killTree(pid)))
    this.pids.clear(); this.child?.kill()
  }
  async shutdown(): Promise<void> {
    this.stopping = true
    clearTimeout(this.restartTimer)
    this.unsubscribe?.()
    try { await this.call('shutdown') } finally {
      await this.forceStop()
    }
  }
}

/** Expected teardown error from the supervisor itself (not a real runtime fault). */
export function isAgentHostShutdownError(error: unknown): boolean {
  if (!error) return false
  const message = error instanceof Error ? error.message : String(error)
  return /Agent Host supervisor is shutting down/i.test(message)
}

/**
 * `session:list` IPC guard: while the supervisor is stopping (or a request already
 * in flight is rejected by shutdown / "Agent Host exited (N)") return [] silently so
 * app teardown does not surface noisy handler errors. Real runtime failures while
 * the host is not stopping still reject unchanged.
 */
export async function listSessionsGuarded<T = unknown>(
  host: Pick<AgentHostClient, 'isStopping' | 'ensureStarted' | 'call'>,
  workspace?: string,
  workspaceId?: string
): Promise<T[]> {
  if (host.isStopping()) return []
  try {
    await host.ensureStarted()
    return await host.call<T[]>('session.list', { workspace, workspaceId })
  } catch (error) {
    if (host.isStopping() || isAgentHostShutdownError(error)) return []
    throw error
  }
}
