import { EventEmitter } from 'node:events'
import { appendFile, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { BrowserProcess } from './BrowserProcess'
import { CdpMirror } from './cdpMirror'
import { CdpPolicy } from './cdpPolicy'
import { connectToPage, CdpConnection, fetchCdpTargets, type CdpTransport } from './cdp'
import { BrowserCache } from './browserCache'
import { buildFastResult, cacheKey, extractExpression, planFastTask, type FastTaskPlan } from './fastTask'
import { faviconCandidates, fetchFaviconData } from './favicon'
import { executeActionPlan, type ActionPlan } from './planExecutor'
import { SidecarClient } from './SidecarClient'
import type {
  BrowserFrame,
  BrowserHandoff,
  BrowserHostState,
  BrowserInputEvent,
  BrowserStartRequest,
  BrowserTaskResult,
  BrowserTaskStatus,
} from './types'

export type CdpConnectFn = typeof connectToPage

export interface BrowserHostOptions {
  sidecar: SidecarClient
  dataDir: string
  proxyPort?: number
  browserFactory?: (profileDir: string) => BrowserProcess
  connect?: CdpConnectFn
  fetchTargets?: typeof fetchCdpTargets
  openConnection?: (wsUrl: string) => Promise<CdpTransport>
  mirrorFactory?: (connection: CdpTransport) => CdpMirror
  policyFactory?: (connection: CdpTransport, request: BrowserStartRequest) => CdpPolicy
  onFrame?: (frame: BrowserFrame) => void
  onEvent?: (event: { runId: string; type: string; [key: string]: unknown }) => void
  onState?: (state: BrowserHostState) => void
  /** Provider config from Nexus (userData); avoids the sidecar reading a stale global config. */
  modelConfig?: () => Promise<{
    model: string
    baseUrl: string
    apiKey: string
    temperature?: number
    reasoningEffort?: string
  }>
  /** Injectable for tests; default probes the page for login/captcha signals. */
  handoffProbe?: () => Promise<BrowserHandoff | null>
  /** Read-only result cache used by the deterministic fast path. */
  cache?: BrowserCache
  /** Disable the fast path (defaults to enabled when a cache is present). */
  fastTasks?: boolean
  /** Persist a terminal result (Nexus main writes it under userData). */
  evidenceWriter?: (runId: string, result: BrowserTaskResult) => Promise<void>
  taskTimeoutMs?: number
  /** Abort a task whose browser engine has not started in time. */
  startupTimeoutMs?: number
}

export class BrowserHost extends EventEmitter {
  private browser: BrowserProcess | undefined
  private cdpUrl: string | undefined
  private pageTargetId: string | undefined
  private connection: CdpTransport | undefined
  private mirror: CdpMirror | undefined
  private policy: CdpPolicy | undefined
  private currentRunId: string | undefined
  private cancelledRunId: string | undefined
  private currentRequest: BrowserStartRequest | undefined
  private handoffTimer: ReturnType<typeof setInterval> | undefined
  private pageInfoTimer: ReturnType<typeof setTimeout> | undefined
  private startupTimer: ReturnType<typeof setTimeout> | undefined
  private startupRunId: string | undefined
  private startupStartedAt: number | undefined
  private timedOutRunId: string | undefined
  private warmup: Promise<boolean> | undefined
  private warmupState: 'idle' | 'warming' | 'ready' | 'failed' = 'idle'
  private readonly startupTimeoutMs: number
  private pendingViewport: { width: number; height: number; deviceScaleFactor?: number } | undefined
  private pendingAgentTab: { targetId: string; url?: string; title?: string } | undefined
  private agentTabSwitch: Promise<void> | undefined
  private handoffArmed = false
  private fastRefreshToken = 0
  private planRunning = false
  private startAttempt = 0
  private cancelledStartAttempt = 0
  private startInFlight = false
  private readonly faviconCache = new Map<string, string | null>()
  private state: BrowserHostState = { status: 'idle' }
  private readonly waiters = new Map<
    string,
    { resolve: (result: BrowserTaskResult) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
  >()

  constructor(private readonly options: BrowserHostOptions) {
    super()
    this.startupTimeoutMs = Math.max(1, options.startupTimeoutMs ?? 30_000)
    options.sidecar.on('task.event', (event: any) => this.onSidecarEvent(event))
    options.sidecar.on('task.result', (payload: any) => this.onSidecarResult(payload))
    options.sidecar.on('heartbeat', (payload: any) => this.emit('heartbeat', payload))
    options.sidecar.on('exit', (info: any) => this.onSidecarExit(info))
    options.sidecar.on('restarting', (info: any) => {
      this.emit('sidecar-restarting', info)
      if (
        this.currentRunId &&
        (this.state.status === 'starting' || this.state.status === 'running')
      ) {
        this.failActiveRun(this.currentRunId, '浏览器引擎正在重启，本轮已停止。')
      }
    })
  }

  getState(): BrowserHostState {
    return this.state
  }

  private trace(event: string, fields: Record<string, unknown> = {}): void {
    const line = JSON.stringify({ ts: new Date().toISOString(), event, ...fields }) + '\n'
    void appendFile(path.join(this.options.dataDir, 'browser-startup.log'), line).catch(() => undefined)
  }

  private startStartupWatch(runId: string, startedAt: number): void {
    this.clearStartupWatch()
    this.startupRunId = runId
    this.startupStartedAt = startedAt
    this.trace('task.startup.watch', { runId, timeoutMs: this.startupTimeoutMs })
    this.startupTimer = setTimeout(() => {
      void this.onStartupTimeout(runId, startedAt)
    }, this.startupTimeoutMs)
    this.startupTimer.unref?.()
  }

  private clearStartupWatch(event?: string, extra: Record<string, unknown> = {}): void {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer)
      this.startupTimer = undefined
    }
    const runId = this.startupRunId
    const startedAt = this.startupStartedAt
    this.startupRunId = undefined
    this.startupStartedAt = undefined
    if (event && runId && startedAt !== undefined) {
      this.trace(event, { runId, ms: Date.now() - startedAt, ...extra })
    }
  }

  private async onStartupTimeout(runId: string, startedAt: number): Promise<void> {
    if (this.startupRunId !== runId) return
    const ms = Date.now() - startedAt
    this.trace('task.startup.timeout', {
      runId,
      ms,
      status: this.state.status,
      url: this.state.url,
      timeoutMs: this.startupTimeoutMs,
    })
    this.startupTimer = undefined
    this.startupRunId = undefined
    this.startupStartedAt = undefined
    this.timedOutRunId = runId
    this.stopHandoffWatch()
    if (this.currentRunId === runId) this.currentRunId = undefined
    void this.policy?.stop().catch(() => undefined)
    const result: BrowserTaskResult = {
      status: 'failed',
      summary: `浏览器引擎启动超过 ${Math.round(this.startupTimeoutMs / 1000)} 秒，已取消本轮；下一轮可直接重新开始。`,
      unverified: ['browser engine startup timeout'],
    }
    // Settle the waiter before cancelling: the sidecar answers a cancel with
    // "cancelled by user", which would otherwise teach the agent that the user
    // interrupted the task instead of the engine timing out.
    this.setState({ status: 'failed', runId, error: result.summary, result })
    const waiter = this.waiters.get(runId)
    if (waiter) {
      clearTimeout(waiter.timer)
      this.waiters.delete(runId)
      waiter.resolve(result)
    }
    this.emit('result', { runId, result })
    try {
      await this.options.sidecar.taskCancel(runId)
    } catch {
      // the run may not have reached the sidecar yet
    }
  }

  async startTask(request: BrowserStartRequest): Promise<{ runId: string }> {
    if (this.planRunning) throw new Error('browser plan is executing; wait for it to finish')
    if (this.startInFlight) throw new Error('browser task is still starting; wait for it to cancel')
    if (this.currentRunId) throw new Error('browser task is still running; wait for cancellation to finish')
    if (this.state.status === 'starting' || this.state.status === 'running') {
      throw new Error('browser task already running')
    }

    this.startInFlight = true
    const attempt = ++this.startAttempt
    this.currentRequest = request
    this.timedOutRunId = undefined
    this.fastRefreshToken += 1
    const taskStartedAt = Date.now()
    this.trace('task.start', { mode: request.mode ?? 'read' })
    this.setState({ status: 'starting', error: undefined, result: undefined, handoff: undefined })
    try {
      // A cached answer does not need Chrome at all. Serve it before starting
      // the browser so a broken/slow Chrome cannot take the cache down with it.
      let fastPlan: FastTaskPlan | null = null
      if ((request.mode ?? 'read') !== 'write' && this.options.cache && this.options.fastTasks !== false) {
        fastPlan = planFastTask(request.goal, this.options.cache.getConfig().enabled)
        const cached = fastPlan ? this.tryFastCache(fastPlan) : null
        if (cached) {
          this.throwIfCancelled(attempt)
          this.emit('started', { runId: cached.runId, url: this.state.url })
          return cached
        }
      }

      await this.ensureBrowser()
      this.throwIfCancelled(attempt)
      this.trace('task.browser.ready', { ms: Date.now() - taskStartedAt })

      try {
        await this.startPolicy(request)
      } catch (error) {
        // The mirrored page can be closed between tasks; a dead CDP connection
        // makes Fetch.enable time out. Reconnect once before failing the task.
        this.trace('policy.start.failed', { message: String(error).slice(0, 200) })
        await this.reconnectMirror()
        await this.startPolicy(request)
      }
      this.throwIfCancelled(attempt)

      if (fastPlan) {
        const fast = await this.tryFastTask(fastPlan).catch((error) => {
          this.trace('fast.failed', { url: fastPlan!.url, message: String(error).slice(0, 200) })
          return null
        })
        if (fast) {
          this.emit('started', { runId: fast.runId, url: this.state.url })
          return fast
        }
      }

      // A cold daemon can outlive the 30s startup watch. Wait for a warm-up
      // separately so the first user task is not cancelled while it boots.
      if (this.warmupState !== 'ready') {
        if (this.warmupState !== 'warming') this.startWarmup()
        const ready = await Promise.race([
          this.warmup ?? Promise.resolve(false),
          new Promise<boolean>((resolve) => {
            const timer = setTimeout(() => resolve(false), 45_000)
            timer.unref?.()
          }),
        ])
        this.trace('task.warmup.wait', { ready })
      }
      this.throwIfCancelled(attempt)

      const run = await this.options.sidecar.taskStart({
        goal: request.goal,
        mode: request.mode ?? 'read',
        policy: request.policy ?? {},
        cdpUrl: this.cdpUrl,
        maxSteps: request.policy?.maxSteps ?? 30,
        timeoutSeconds: request.policy?.timeoutSeconds ?? 300,
        ...(request.model ? { model: request.model } : {}),
        ...(request.taskId ? { taskId: request.taskId } : {}),
        ...(this.options.modelConfig ? { modelConfig: await this.options.modelConfig() } : {}),
      })
      this.trace('task.sidecar.started', { ms: Date.now() - taskStartedAt, runId: run.runId })

      if (this.cancelledStartAttempt === attempt) {
        await this.options.sidecar.taskCancel(run.runId).catch(() => undefined)
        throw new Error('browser task cancelled')
      }

      this.startStartupWatch(run.runId, taskStartedAt)
      this.currentRunId = run.runId
      this.setState({ status: 'running', runId: run.runId })
      this.startHandoffWatch()
      this.emit('started', { runId: run.runId, url: this.state.url })
      return run
    } catch (error) {
      this.stopHandoffWatch()
      const message = error instanceof Error ? error.message : String(error)
      const cancelled = this.cancelledStartAttempt === attempt
      // A newer start may have taken over after this attempt was cancelled; do
      // not let the old attempt overwrite the new state.
      if (this.startAttempt === attempt) {
        this.clearStartupWatch('task.startup.failed', { message, ms: Date.now() - taskStartedAt })
        this.trace('task.failed', { ms: Date.now() - taskStartedAt, error: message })
        // A failed start must not leave the read-only policy on the page.
        void this.policy?.stop().catch(() => undefined)
        this.currentRequest = undefined
        this.handoffArmed = false
        this.setState(
          cancelled
            ? { status: 'cancelled', error: undefined, result: undefined }
            : { status: 'failed', error: message }
        )
      }
      throw error
    } finally {
      if (this.startAttempt === attempt) this.startInFlight = false
    }
  }

  private throwIfCancelled(attempt: number): void {
    if (this.cancelledStartAttempt === attempt) throw new Error('browser task cancelled')
  }

  private async startPolicy(request: BrowserStartRequest): Promise<void> {
    if (!this.connection) return
    await this.policy?.stop()
    this.policy =
      this.options.policyFactory?.(this.connection, request) ??
      new CdpPolicy(this.connection, {
        readOnly: true,
        allowedDomains: request.policy?.allowedDomains,
        onDecision: (decision) => this.emit('policy', decision),
      })
    await this.policy.start()
  }

  private async reconnectMirror(): Promise<void> {
    try {
      await this.mirror?.stop()
    } catch {
      // the old mirror may already be gone
    }
    this.connection?.close?.()
    this.connection = undefined
    this.mirror = undefined
    this.pageTargetId = undefined
    this.policy = undefined
    await this.ensureBrowser()
  }

  /** Serve a cached extraction without touching Chrome. */
  private tryFastCache(plan: FastTaskPlan): { runId: string } | null {
    const cache = this.options.cache
    if (!cache) return null
    const key = cacheKey(plan)
    const cached = cache.get(key)
    if (!cached) return null
    const result = buildFastResult(plan, cached.entry.data, cached.entry.fetchedAt, true)
    if (!result) return null
    const previousUrl = this.state.url
    const runId = `fast-${Date.now().toString(36)}`
    this.setState({
      status: 'completed',
      runId,
      url: cached.entry.url,
      result,
      error: undefined,
      handoff: undefined,
    })
    this.trace('fast.cache', { key, stale: cached.stale, ageMs: Date.now() - cached.entry.fetchedAt })
    if (previousUrl !== cached.entry.url) void this.mirror?.navigate(cached.entry.url).catch(() => undefined)
    if (cached.stale) void this.refreshFastTask(plan, key).catch(() => undefined)
    void this.options.evidenceWriter?.(runId, result).catch(() => undefined)
    this.currentRequest = undefined
    this.handoffArmed = false
    return { runId }
  }

  private async tryFastTask(plan: FastTaskPlan): Promise<{ runId: string } | null> {
    const cache = this.options.cache!
    const key = cacheKey(plan)
    const cached = cache.get(key)
    if (cached) {
      const result = buildFastResult(plan, cached.entry.data, cached.entry.fetchedAt, true)
      if (result) {
        const previousUrl = this.state.url
        const runId = `fast-${Date.now().toString(36)}`
        this.setState({
          status: 'completed',
          runId,
          url: cached.entry.url,
          result,
          error: undefined,
          handoff: undefined,
        })
        this.trace('fast.cache', { key, stale: cached.stale, ageMs: Date.now() - cached.entry.fetchedAt })
        // The pane may still show another page; point it at the cached one without blocking the answer.
        if (previousUrl !== cached.entry.url) void this.mirror?.navigate(cached.entry.url).catch(() => undefined)
        if (cached.stale) void this.refreshFastTask(plan, key).catch(() => undefined)
        void this.options.evidenceWriter?.(runId, result).catch(() => undefined)
        // The tool-style task is over; do not leave manual browsing blocked by Fetch.
        void this.policy?.stop().catch(() => undefined)
        this.currentRequest = undefined
        this.handoffArmed = false
        return { runId }
      }
    }
    return this.runFastExtraction(plan)
  }

  private async runFastExtraction(plan: FastTaskPlan): Promise<{ runId: string }> {
    if (!this.mirror) throw new Error('mirror is not ready')
    const startedAt = Date.now()
    await this.mirror.navigate(plan.url)
    await this.waitForPageReady()
    const data = await this.mirror.evaluate<unknown>(extractExpression(plan))
    const fetchedAt = Date.now()
    const result = buildFastResult(plan, data, fetchedAt, false)
    if (!result) throw new Error('fast path produced no results')
    const cache = this.options.cache!
    cache.set({
      key: cacheKey(plan),
      url: plan.url,
      kind: plan.kind,
      data,
      evidence: result.evidence ?? [],
      fetchedAt,
      ttlMs: cache.ttlFor(plan.ttlClass),
    })
    const runId = `fast-${fetchedAt.toString(36)}`
    this.setState({ status: 'completed', runId, url: plan.url, result, error: undefined, handoff: undefined })
    this.trace('fast.done', { url: plan.url, ms: Date.now() - startedAt, rows: Array.isArray(data) ? data.length : 1 })
    void this.options.evidenceWriter?.(runId, result).catch(() => undefined)
    // The fast path is a task too: release the read-only policy when it ends.
    void this.policy?.stop().catch(() => undefined)
    this.currentRequest = undefined
    this.handoffArmed = false
    return { runId }
  }

  private async refreshFastTask(plan: FastTaskPlan, key: string): Promise<void> {
    if (!this.mirror || !this.options.cache) return
    const token = this.fastRefreshToken
    const cancelled = () =>
      token !== this.fastRefreshToken ||
      this.planRunning ||
      this.state.status === 'starting' ||
      this.state.status === 'running'
    try {
      if (cancelled()) return
      await this.mirror.navigate(plan.url)
      await this.waitForPageReady()
      if (cancelled()) return
      const data = await this.mirror.evaluate<unknown>(extractExpression(plan))
      const result = buildFastResult(plan, data, Date.now(), false)
      if (!result) return
      this.options.cache.set({
        key,
        url: plan.url,
        kind: plan.kind,
        data,
        evidence: result.evidence ?? [],
        fetchedAt: Date.now(),
        ttlMs: this.options.cache.ttlFor(plan.ttlClass),
      })
      this.trace('fast.refreshed', { key })
    } catch {
      // stale data remains; the next task retries
    }
  }

  private async waitForPageReady(timeoutMs = 8000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      try {
        if ((await this.mirror?.evaluate<string>('document.readyState')) === 'complete') return
      } catch {
        // navigation may still be in flight
      }
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
  }

  private async ensureBrowser(): Promise<void> {
    const startedAt = Date.now()
    this.trace('ensure.start')
    if (!this.browser) {
      const profileDir = path.join(this.options.dataDir, 'browser-agent', 'profile')
      this.browser =
        this.options.browserFactory?.(profileDir) ??
        new BrowserProcess({ profileDir, proxyPort: this.options.proxyPort })
      const started = await this.browser.start()
      this.cdpUrl = started.cdpUrl
      this.trace('chrome.ready', { ms: Date.now() - startedAt, cdpUrl: started.cdpUrl })
    }

    if (!this.connection || !this.mirror) {
      const connect = this.options.connect ?? connectToPage
      const { connection, target } = await connect(this.cdpUrl!)
      this.trace('cdp.ready', { ms: Date.now() - startedAt })
      this.connection = connection
      this.pageTargetId = target.id
      this.mirror = this.options.mirrorFactory?.(connection) ?? new CdpMirror(connection)
      this.mirror.onWindowOpen = (url) => {
        void this.followWindowOpen(url).catch(() => undefined)
      }
      this.mirror.onPageNavigated = () => {
        this.handoffArmed = true
        this.schedulePageInfo()
      }
      await this.mirror.start((frame) => this.onFrame(frame))
      this.trace('mirror.ready', { ms: Date.now() - startedAt })
      try {
        await this.mirror.setDownloadBehavior(path.join(this.options.dataDir, 'browser-agent', 'downloads'))
      } catch {
        // downloads are best-effort; the page must still load
      }
      this.mirror.enableDialogs((dialog) => this.emit('dialog', dialog))
      if (this.pendingViewport) {
        await this.mirror
          .setViewport(this.pendingViewport.width, this.pendingViewport.height, this.pendingViewport.deviceScaleFactor)
          .catch(() => undefined)
      }
      this.setState({ url: target.url, title: target.title, targetId: target.id })
      const prewarm = (
        this.options.sidecar as unknown as {
          prewarm?: (url: string) => Promise<{ ok: boolean; ready: boolean; error?: string }>
        }
      ).prewarm
      if (this.cdpUrl && typeof prewarm === 'function') {
        this.trace('prewarm.requested', { ms: Date.now() - startedAt })
        void prewarm
          .call(this.options.sidecar, this.cdpUrl)
          .then((result) => {
            this.trace('prewarm.accepted', { ms: Date.now() - startedAt, ok: result.ok, ready: result.ready })
            if (!result.ok) this.emit('prewarm', result)
          })
          .catch((error) => {
            this.trace('prewarm.error', { message: String(error) })
            this.emit('prewarm-error', { message: String(error) })
          })
      }
    }
  }

  async setViewport(width: number, height: number, deviceScaleFactor?: number): Promise<void> {
    this.pendingViewport = { width, height, deviceScaleFactor }
    if (this.mirror) await this.mirror.setViewport(width, height, deviceScaleFactor)
  }

  /** Start Chrome/CDP/mirror and the sidecar daemon before the first user task. */
  async prewarm(): Promise<void> {
    if (this.state.status === 'starting' || this.state.status === 'running') return
    const startedAt = Date.now()
    this.trace('prewarm.start')
    try {
      await this.ensureBrowser()
      const ready = await this.startWarmup()
      this.trace('prewarm.done', { ms: Date.now() - startedAt, ready })
      if (!ready) throw new Error('browser engine warmup did not finish')
    } catch (error) {
      this.trace('prewarm.failed', { ms: Date.now() - startedAt, message: String(error) })
      throw error
    }
  }

  /** One shared warm-up: prewarm at app start, retried if the daemon stalls. */
  private startWarmup(): Promise<boolean> {
    if (this.warmupState === 'ready') return Promise.resolve(true)
    if (this.warmupState === 'warming' && this.warmup) return this.warmup
    this.warmupState = 'warming'
    const promise = this.runWarmup()
      .then((ready) => {
        this.warmupState = ready ? 'ready' : 'failed'
        return ready
      })
      .catch(() => {
        this.warmupState = 'failed'
        return false
      })
    this.warmup = promise
    return promise
  }

  private async runWarmup(): Promise<boolean> {
    const cdpUrl = this.cdpUrl
    if (!cdpUrl) return false
    for (let attempt = 1; attempt <= 2; attempt++) {
      this.trace('warmup.attempt', { attempt })
      try {
        await this.options.sidecar.prewarm(cdpUrl)
      } catch {
        // a failed request is retried by the next attempt
      }
      const deadline = Date.now() + 120_000
      while (Date.now() < deadline) {
        const status = await this.options.sidecar.browserReady().catch(() => null)
        if (status?.ready) {
          this.trace('warmup.ready', { attempt })
          return true
        }
        if (status && !status.starting) break
        await new Promise((resolve) => setTimeout(resolve, 500))
      }
      this.trace('warmup.attempt.failed', { attempt })
    }
    return false
  }

  async getTargets(): Promise<
    Array<{ id: string; url: string; title: string; active: boolean }>
  > {
    if (!this.cdpUrl) return []
    const targets = await fetchCdpTargets(this.cdpUrl)
    return targets
      .filter((target) => target.type === 'page')
      .map((target) => ({
        id: target.id,
        url: target.url,
        title: target.title ?? '',
        active: target.id === this.pageTargetId,
      }))
  }

  async activateTarget(targetId: string): Promise<void> {
    if (this.planRunning) throw new Error('browser plan is executing; wait for it to finish')
    if (this.state.status === 'starting' || this.state.status === 'running') {
      throw new Error('browser task is running; wait before switching tabs')
    }
    if (!this.cdpUrl) throw new Error('browser is not running')
    if (targetId !== this.pageTargetId) await this.switchMirrorTo(targetId)
  }

  async closeTarget(targetId: string): Promise<void> {
    if (this.planRunning) throw new Error('browser plan is executing; wait for it to finish')
    if (this.state.status === 'starting' || this.state.status === 'running') {
      throw new Error('browser task is running; wait before closing tabs')
    }
    if (!this.cdpUrl) throw new Error('browser is not running')
    const targets = (await fetchCdpTargets(this.cdpUrl)).filter((target) => target.type === 'page')
    if (targets.length <= 1) throw new Error('cannot close the last browser tab')
    if (targetId === this.pageTargetId) {
      const next = targets.find((target) => target.id !== targetId)
      if (next) await this.switchMirrorTo(next.id)
    }
    const response = await fetch(new URL(`/json/close/${targetId}`, this.cdpUrl).toString())
    if (!response.ok) throw new Error(`close tab failed: HTTP ${response.status}`)
    this.schedulePageInfo()
  }

  async newTab(url = 'about:blank'): Promise<{ id: string }> {
    if (this.planRunning) throw new Error('browser plan is executing; wait for it to finish')
    if (this.state.status === 'starting' || this.state.status === 'running') {
      throw new Error('browser task is running; wait before opening tabs')
    }
    await this.ensureBrowser()
    if (!this.cdpUrl) throw new Error('browser is not running')
    const response = await fetch(new URL(`/json/new?${encodeURIComponent(url)}`, this.cdpUrl).toString(), {
      method: 'PUT',
    })
    if (!response.ok) throw new Error(`open tab failed: HTTP ${response.status}`)
    const target = (await response.json()) as { id?: string }
    if (!target.id) throw new Error('open tab returned no target id')
    await this.switchMirrorTo(target.id)
    return { id: target.id }
  }

  async listDownloads(): Promise<Array<{ name: string; path: string; size: number; mtime: number }>> {
    const dir = path.join(this.options.dataDir, 'browser-agent', 'downloads')
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    const files: Array<{ name: string; path: string; size: number; mtime: number }> = []
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const full = path.join(dir, entry.name)
      const info = await stat(full).catch(() => null)
      if (info) files.push({ name: entry.name, path: full, size: info.size, mtime: info.mtimeMs })
    }
    return files.sort((left, right) => right.mtime - left.mtime).slice(0, 50)
  }

  async uploadFile(filePath: string): Promise<{ name: string; size: number }> {
    if (this.planRunning) throw new Error('browser plan is executing; wait for it to finish')
    if (this.state.status === 'starting' || this.state.status === 'running') {
      throw new Error('browser task is running; wait before uploading')
    }
    const info = await stat(filePath).catch(() => null)
    if (!info?.isFile()) throw new Error(`file not found: ${filePath}`)
    await this.ensureBrowser()
    if (!this.mirror) throw new Error('browser is not running')
    await this.mirror.setFileInputFiles('', [filePath])
    return { name: path.basename(filePath), size: info.size }
  }

  async navigate(rawUrl: string): Promise<{ url: string }> {
    if (this.planRunning) throw new Error('browser plan is executing; wait for it to finish')
    if (this.state.status === 'starting' || this.state.status === 'running') {
      throw new Error('browser task is running; cancel it before manual navigation')
    }
    const url = normalizeBrowserUrl(rawUrl)
    await this.ensureBrowser()
    await this.policy?.stop()
    await this.mirror!.navigate(url)
    await new Promise((resolve) => setTimeout(resolve, 400))
    await this.refreshPageInfo()
    this.setState({
      status: this.state.status === 'waiting_user' ? 'waiting_user' : 'idle',
      error: undefined,
    })
    return { url: this.state.url ?? url }
  }

  async reload(): Promise<void> {
    if (this.planRunning) throw new Error('browser plan is executing; wait for it to finish')
    if (!this.mirror) throw new Error('browser is not running')
    await this.mirror.reload()
    await new Promise((resolve) => setTimeout(resolve, 400))
    await this.refreshPageInfo()
  }

  async goBack(): Promise<void> {
    if (this.planRunning) throw new Error('browser plan is executing; wait for it to finish')
    if (!this.mirror) throw new Error('browser is not running')
    await this.mirror.goBack()
    await new Promise((resolve) => setTimeout(resolve, 400))
    await this.refreshPageInfo()
  }

  async goForward(): Promise<void> {
    if (this.planRunning) throw new Error('browser plan is executing; wait for it to finish')
    if (!this.mirror) throw new Error('browser is not running')
    await this.mirror.goForward()
    await new Promise((resolve) => setTimeout(resolve, 400))
    await this.refreshPageInfo()
  }

  private async followWindowOpen(url: string): Promise<void> {
    // Single-pane browser: collapse a page-opened tab into the visible page.
    if (this.state.status !== 'idle' && this.state.status !== 'waiting_user') return
    if (!/^https?:/i.test(url)) return
    await this.navigate(url)
    setTimeout(() => {
      void this.closeExtraPages()
    }, 500).unref?.()
  }

  private async closeExtraPages(): Promise<void> {
    if (!this.cdpUrl) return
    try {
      const targets = await fetchCdpTargets(this.cdpUrl)
      await Promise.all(
        targets
          .filter((target) => target.type === 'page' && target.id !== this.pageTargetId)
          .map((target) =>
            fetch(new URL(`/json/close/${target.id}`, this.cdpUrl).toString()).catch(() => undefined)
          )
      )
    } catch {
      // closing popups is best-effort
    }
  }

  private schedulePageInfo(): void {
    clearTimeout(this.pageInfoTimer)
    this.pageInfoTimer = setTimeout(() => {
      void this.refreshPageInfo()
    }, 150)
    this.pageInfoTimer.unref?.()
  }

  private async refreshPageInfo(): Promise<void> {
    if (!this.mirror) return
    try {
      const info = await this.mirror.getPageInfo()
      const keepFavicon = this.state.url === info.url ? this.state.favicon : undefined
      this.setState({ url: info.url, title: info.title, favicon: keepFavicon })
      if (keepFavicon) return
      void this.resolveFavicon(info.url, info.iconUrl).then((favicon) => {
        if (favicon && this.state.url === info.url) this.setState({ favicon })
      })
    } catch {
      // a navigation may still be committing
    }
  }

  private async resolveFavicon(pageUrl: string, iconUrl?: string): Promise<string | undefined> {
    for (const url of faviconCandidates(pageUrl, iconUrl)) {
      if (this.faviconCache.has(url)) {
        const cached = this.faviconCache.get(url)
        if (cached) return cached
        continue
      }
      const data = await fetchFaviconData(url)
      this.faviconCache.set(url, data ?? null)
      if (this.faviconCache.size > 64) {
        const oldest = this.faviconCache.keys().next().value
        if (oldest) this.faviconCache.delete(oldest)
      }
      if (data) return data
    }
    return undefined
  }

  async cancelTask(): Promise<boolean> {
    this.stopHandoffWatch()
    this.clearStartupWatch('task.startup.cancelled', { runId: this.currentRunId ?? this.startupRunId ?? '' })
    // A sidecar run can report phase=starting after task.start returned. Cancel
    // that run first; keep the read-only policy until the sidecar acknowledges,
    // otherwise a cancelled read-only task could still submit a form.
    if (this.currentRunId) {
      this.cancelledRunId = this.currentRunId
      await this.options.sidecar.taskCancel(this.currentRunId).catch(() => undefined)
      this.setState({ status: 'cancelled', handoff: undefined, error: undefined })
      return true
    }
    if (this.state.status === 'starting') {
      // The runId only exists after sidecar.taskStart; mark the start aborted
      // and let startTask unwind Chrome/policy/daemon startup.
      this.cancelledStartAttempt = this.startAttempt
      void this.policy?.stop().catch(() => undefined)
      this.setState({ status: 'cancelled', handoff: undefined, error: undefined, result: undefined })
      return true
    }
    if (this.state.status === 'waiting_user') {
      this.setState({ status: 'cancelled', handoff: undefined })
      return false
    }
    return false
  }

  async input(event: BrowserInputEvent): Promise<void> {
    if (this.planRunning) throw new Error('browser plan is executing; wait for it to finish')
    await this.mirror?.dispatchInput(event)
  }

  async screenshot(): Promise<string | undefined> {
    return this.mirror?.screenshot()
  }

  async evaluate<T = unknown>(expression: string): Promise<T | undefined> {
    return this.mirror?.evaluate<T>(expression)
  }

  async executePlan(plan: ActionPlan, approved: boolean): Promise<unknown> {
    if (this.planRunning) throw new Error('another browser plan is already executing')
    if (this.state.status === 'starting' || this.state.status === 'running') {
      throw new Error('browser task is running; wait before executing a plan')
    }
    if (this.state.status === 'waiting_user') {
      throw new Error('browser is waiting for the user; finish the handoff before executing a plan')
    }
    if (!this.mirror) throw new Error('browser is not running')
    this.planRunning = true
    this.fastRefreshToken += 1
    this.setState({ planRunning: true })
    try {
      // An approved write plan runs in manual mode. Do not re-enable the
      // read-only policy afterwards: the task is over and the user may need to
      // finish a login/payment step by hand. The next task starts its own policy.
      await this.policy?.stop()
      // Keep the plan below the 120s host RPC timeout so the caller never
      // believes it failed while a submit is still in flight.
      return await executeActionPlan(this.mirror, plan, {
        approved,
        deadline: Date.now() + 110_000,
      })
    } finally {
      this.planRunning = false
      this.setState({ planRunning: false })
    }
  }

  async resume(): Promise<{ runId: string }> {
    if (!this.currentRequest) throw new Error('no browser task to resume')
    const goal = `${this.currentRequest.goal}\n\n用户已完成登录/验证。请重新观察当前页面，然后继续完成原目标。`
    return this.startTask({ ...this.currentRequest, goal, taskId: undefined })
  }

  async pollHandoff(): Promise<void> {
    if (this.cancelledRunId) return
    if (this.state.status !== 'running' || !this.mirror) return
    if (!this.handoffArmed) return
    let handoff: BrowserHandoff | null
    try {
      handoff = this.options.handoffProbe ? await this.options.handoffProbe() : await this.detectHandoff()
    } catch {
      return
    }
    if (handoff) await this.pauseForHandoff(handoff)
  }

  private startHandoffWatch(): void {
    this.stopHandoffWatch()
    // Never probe the page left over from the previous task: arm only after the
    // agent navigates during this run.
    this.handoffArmed = false
    this.handoffTimer = setInterval(() => {
      void this.pollHandoff()
    }, 2000)
    this.handoffTimer.unref?.()
  }

  private stopHandoffWatch(): void {
    if (this.handoffTimer) {
      clearInterval(this.handoffTimer)
      this.handoffTimer = undefined
    }
  }

  private async detectHandoff(): Promise<BrowserHandoff | null> {
    if (!this.mirror) return null
    const signal = await this.mirror.evaluate<{
      login?: boolean
      captcha?: boolean
      mfa?: boolean
      payment?: boolean
    }>(
      `(() => {
        const host = location.hostname || '';
        const path = location.pathname || '';
        const text = String((document.body && document.body.innerText) || '').slice(0, 4000);
        // Documentation/wiki paths can legitimately contain "captcha", "auth"
        // or "verify"; they are not walls unless a widget/text says so.
        const docLike = /^\/(wiki|docs?|blog|articles?|posts?|help|support)\//i.test(path);
        const hasPassword = !!document.querySelector('input[type="password"]');
        const captchaWidget = !!document.querySelector(
          'iframe[src*="captcha" i], iframe[src*="recaptcha" i], iframe[src*="hcaptcha" i], [class*="captcha" i], [id*="captcha" i]'
        );
        // A password field alone is not a wall: many pages carry a hidden or
        // overlay login form. Only an auth URL means the page needs credentials;
        // a real form wall is still reported by the browser agent itself.
        const login =
          !docLike &&
          (/(^|[/.-])(login|signin|sign-in|auth)([/.-]|$)/i.test(path) ||
            /^(login|signin|sign-in|passport)\./i.test(host));
        const captcha =
          captchaWidget ||
          (!docLike && /(^|[/.-])captcha([/.-]|$)/i.test(path)) ||
          /请完成.{0,8}(验证|验证码)|请输入.{0,6}验证码|拖动.{0,8}滑块|点击.{0,8}验证|需要.{0,6}(验证码|人机验证|滑块验证)|请通过.{0,8}(验证|人机验证)/i.test(text);
        const mfa =
          !docLike &&
          (/(^|[/.-])(mfa|two-factor|2fa|otp)([/.-]|$)/i.test(path) ||
            (!!document.querySelector('input[autocomplete="one-time-code" i], input[name*="otp" i], input[id*="otp" i]') &&
              /验证码|verification code/i.test(text)));
        const payment =
          /(^|[/.-])(checkout|payment|pay|cashier|order-confirm)([/.-]|$)/i.test(path) &&
          /支付|付款|收银台|确认订单|提交订单|pay now|place order/i.test(text);
        return { login, captcha, mfa, payment, hasPassword };
      })()`
    )
    if (signal?.captcha) {
      return { reason: 'CAPTCHA', message: '页面要求安全验证（滑块/人机验证）。请在右侧浏览器完成验证，然后点“继续”。' }
    }
    if (signal?.login) {
      return { reason: 'LOGIN_REQUIRED', message: '页面要求登录。请在右侧浏览器完成登录，然后点“继续”。' }
    }
    if (signal?.mfa) {
      return { reason: 'MFA', message: '页面要求短信或多因素验证。请在右侧浏览器完成验证，然后点“继续”。' }
    }
    if (signal?.payment) {
      return { reason: 'PAYMENT', message: '任务到达支付环节。请在右侧浏览器确认并完成操作，然后点“继续”。' }
    }
    return null
  }

  private async pauseForHandoff(handoff: BrowserHandoff): Promise<void> {
    if (this.state.status !== 'running') return
    this.stopHandoffWatch()
    this.setState({ status: 'waiting_user', handoff })

    const runId = this.currentRunId
    if (!runId) return
    const blocked: BrowserTaskResult = {
      status: 'blocked',
      summary: handoff.message,
      blocked_reason: handoff.reason,
    }
    // The user must be able to log in / solve the captcha, so the read-only
    // Fetch policy must be off while the task waits.
    try {
      await this.policy?.stop()
    } catch {
      // ignore
    }
    // The wall may have failed earlier because the policy blocked its POST or
    // redirect; reload it once with the policy off so the user can take over.
    void this.mirror?.reload?.().catch(() => undefined)
    const waiter = this.waiters.get(runId)
    if (waiter) {
      clearTimeout(waiter.timer)
      this.waiters.delete(runId)
      waiter.resolve(blocked)
    }
    try {
      await this.options.sidecar.taskCancel(runId)
    } catch {
      // the run may have already finished
    }
    if (this.currentRunId === runId) this.currentRunId = undefined
  }

  waitForResult(runId: string, timeoutMs = this.options.taskTimeoutMs ?? 330_000): Promise<BrowserTaskResult> {
    if (this.state.result && this.state.runId === runId) return Promise.resolve(this.state.result)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(runId)
        reject(new Error(`browser task result timeout: ${runId}`))
      }, timeoutMs)
      this.waiters.set(runId, { resolve, reject, timer })
    })
  }

  async shutdown(): Promise<void> {
    this.stopHandoffWatch()
    this.clearStartupWatch('task.startup.shutdown', { runId: this.currentRunId ?? '' })
    clearTimeout(this.pageInfoTimer)
    this.pageInfoTimer = undefined
    try {
      await this.options.sidecar.shutdown()
    } catch {
      // ignore
    }
    try {
      await this.policy?.stop()
    } catch {
      // ignore
    }
    try {
      await this.mirror?.stop()
    } catch {
      // ignore
    }
    try {
      this.connection?.close()
    } catch {
      // ignore
    }
    try {
      await this.browser?.stop()
    } catch {
      // ignore
    }
    this.browser = undefined
    this.cdpUrl = undefined
    this.pageTargetId = undefined
    this.connection = undefined
    this.mirror = undefined
    this.policy = undefined
    this.currentRunId = undefined
    this.setState({ status: 'idle' })
  }

  private onFrame(frame: BrowserFrame): void {
    this.options.onFrame?.(frame)
    this.emit('frame', frame)
  }

  private onSidecarEvent(event: any): void {
    this.options.onEvent?.(event)
    this.emit('event', event)

    const phase = String(event?.phase ?? '')
    // A cancelled run can still emit starting/agent_run/tab; do not let it
    // resurrect the task or move the pane while cancellation is in flight.
    if (
      this.cancelledRunId &&
      (!event?.runId || String(event.runId) === this.cancelledRunId) &&
      (phase === 'starting' || phase === 'agent_run' || phase === 'tab')
    )
      return
    if (phase === 'starting') this.setState({ status: 'starting' })
    else if (phase === 'agent_run') {
      this.clearStartupWatch('task.startup.complete', { runId: String(event?.runId ?? '') })
      this.setState({ status: 'running' })
    } else if (
      phase === 'cancelled' &&
      this.state.status !== 'waiting_user' &&
      String(event?.runId ?? '') !== this.timedOutRunId
    )
      this.setState({ status: 'cancelled' })
    else if (phase === 'tab') this.followAgentTab(event)
  }

  private followAgentTab(event: any): void {
    if (this.planRunning) return
    const targetId = String(event?.targetId ?? '')
    if (!targetId) return
    const url = event?.url ? String(event.url) : undefined
    const title = event?.title ? String(event.title) : undefined
    if (targetId === this.pageTargetId) {
      this.setState({ ...(url ? { url } : {}), ...(title ? { title } : {}) })
      return
    }
    this.pendingAgentTab = { targetId, url, title }
    if (this.agentTabSwitch) return
    this.agentTabSwitch = this.drainAgentTabSwitch().finally(() => {
      this.agentTabSwitch = undefined
    })
  }

  private async drainAgentTabSwitch(): Promise<void> {
    while (this.pendingAgentTab) {
      const next = this.pendingAgentTab
      this.pendingAgentTab = undefined
      if (next.targetId === this.pageTargetId) {
        this.setState({ ...(next.url ? { url: next.url } : {}), ...(next.title ? { title: next.title } : {}) })
        continue
      }
      try {
        await this.switchMirrorTo(next.targetId)
      } catch (error) {
        this.trace('mirror.follow.failed', { targetId: next.targetId, message: String(error) })
        if (this.state.status === 'starting' || this.state.status === 'running') {
          this.failActiveRun(
            this.currentRunId ?? '',
            '浏览器只读策略恢复失败，已停止本轮任务。请重新开始或手动继续。'
          )
        }
      }
    }
  }

  /** The agent works in its own tab; the visible pane has to show that tab, not the launch page. */
  private async switchMirrorTo(targetId: string): Promise<void> {
    if (this.planRunning || !this.cdpUrl || targetId === this.pageTargetId) return
    const targets = await (this.options.fetchTargets ?? fetchCdpTargets)(this.cdpUrl)
    const target = targets.find((item) => item.id === targetId && item.type === 'page')
    if (!target?.webSocketDebuggerUrl) return
    const connection = await (this.options.openConnection ?? CdpConnection.open)(target.webSocketDebuggerUrl)
    const mirror = this.options.mirrorFactory?.(connection) ?? new CdpMirror(connection)
    mirror.onWindowOpen = (url) => {
      void this.followWindowOpen(url).catch(() => undefined)
    }
    mirror.onPageNavigated = () => {
      this.handoffArmed = true
      this.schedulePageInfo()
    }
    await mirror.start((frame) => this.onFrame(frame))
    if (this.planRunning) {
      await mirror.stop().catch(() => undefined)
      connection.close?.()
      return
    }
    try {
      await mirror.setDownloadBehavior(path.join(this.options.dataDir, 'browser-agent', 'downloads'))
    } catch {
      // downloads are best-effort; the page must still load
    }
    mirror.enableDialogs((dialog) => this.emit('dialog', dialog))
    if (this.pendingViewport) {
      await mirror
        .setViewport(this.pendingViewport.width, this.pendingViewport.height, this.pendingViewport.deviceScaleFactor)
        .catch(() => undefined)
    }
    const previousMirror = this.mirror
    const previousConnection = this.connection
    const previousPolicy = this.policy
    let nextPolicy: CdpPolicy | undefined
    // Only an in-flight task gets a read-only policy. During waiting_user the
    // user must be able to log in, and after a task ends manual browsing must
    // not silently fail POSTs.
    if (this.currentRequest && (this.state.status === 'starting' || this.state.status === 'running')) {
      nextPolicy =
        this.options.policyFactory?.(connection, this.currentRequest) ??
        new CdpPolicy(connection, {
          readOnly: true,
          allowedDomains: this.currentRequest.policy?.allowedDomains,
          onDecision: (decision) => this.emit('policy', decision),
        })
      try {
        await nextPolicy.start()
      } catch (first) {
        this.trace('policy.switch.failed', { targetId, message: String(first).slice(0, 200) })
        await nextPolicy.stop().catch(() => undefined)
        await new Promise((resolve) => setTimeout(resolve, 200))
        try {
          await nextPolicy.start()
        } catch (error) {
          await mirror.stop().catch(() => undefined)
          connection.close?.()
          throw error
        }
      }
    }
    this.mirror = mirror
    this.connection = connection
    this.policy = nextPolicy
    this.pageTargetId = targetId
    this.setState({ url: target.url, title: target.title, targetId })
    if (this.state.status === 'running') this.handoffArmed = true
    this.trace('mirror.follow', { targetId, url: target.url })
    void previousPolicy?.stop().catch(() => undefined)
    void previousMirror?.stop().catch(() => undefined)
    previousConnection?.close?.()
    this.schedulePageInfo()
  }

  private onSidecarResult(payload: any): void {
    const runId = String(payload?.runId ?? this.currentRunId ?? '')
    if (runId && runId === this.timedOutRunId) return
    const result = payload?.result as BrowserTaskResult | undefined
    if (!result) return
    this.stopHandoffWatch()
    this.clearStartupWatch('task.startup.result', {
      runId: String(payload?.runId ?? ''),
      status: result.status,
    })
    if (this.state.status === 'waiting_user' && result.status === 'cancelled') {
      if (runId === this.cancelledRunId) this.cancelledRunId = undefined
      return
    }
    const wasCancelled = Boolean(runId && runId === this.cancelledRunId)
    if (wasCancelled) this.cancelledRunId = undefined
    if (this.currentRunId === runId) this.currentRunId = undefined
    // A cancel raced a completed result: the user asked to stop, so never
    // report the task as completed.
    const finalResult: BrowserTaskResult = wasCancelled
      ? {
          status: 'cancelled',
          summary: '任务已取消。',
          data: result.data,
          evidence: result.evidence,
          unverified: ['cancelled by user'],
        }
      : result
    const handoff = handoffFromBrowserResult(finalResult)
    if (handoff) {
      // The task already ended, but the user still has to clear a login or
      // captcha wall. Keep the browser interactive and offer "continue".
      void this.policy?.stop().catch(() => undefined)
      this.currentRunId = undefined
      const handoffUrl = handoffUrlFromResult(finalResult)
      if (handoffUrl) {
        const mirror = this.mirror as unknown as { navigate?: (url: string) => Promise<void> }
        void mirror.navigate?.(handoffUrl).catch(() => undefined)
      }
      this.setState({ status: 'waiting_user', runId, result: finalResult, handoff })
    } else {
      // The run is over: release the read-only policy so manual browsing
      // (including form submissions) works again.
      void this.policy?.stop().catch(() => undefined)
      this.currentRequest = undefined
      this.handoffArmed = false
      this.setState({
        status: wasCancelled ? 'cancelled' : normalizeStatus(finalResult.status),
        runId,
        result: finalResult,
        handoff: undefined,
      })
    }
    void this.options.evidenceWriter?.(runId, finalResult).catch(() => undefined)

    const waiter = this.waiters.get(runId)
    if (waiter) {
      clearTimeout(waiter.timer)
      this.waiters.delete(runId)
      waiter.resolve(finalResult)
    }
    this.emit('result', { runId, result: finalResult })
  }

  /** Fail the active run once and settle every waiter; late sidecar results are ignored. */
  private failActiveRun(runId: string, message: string): void {
    if (!runId) return
    this.timedOutRunId = runId
    if (this.cancelledRunId === runId) this.cancelledRunId = undefined
    this.stopHandoffWatch()
    this.clearStartupWatch('task.failed', { runId, message })
    void this.policy?.stop().catch(() => undefined)
    if (this.currentRunId === runId) this.currentRunId = undefined
    if (this.cancelledRunId === runId) this.cancelledRunId = undefined
    this.currentRequest = undefined
    this.handoffArmed = false
    const result: BrowserTaskResult = {
      status: 'failed',
      summary: message,
      unverified: [message],
    }
    const waiter = this.waiters.get(runId)
    if (waiter) {
      clearTimeout(waiter.timer)
      this.waiters.delete(runId)
      waiter.resolve(result)
    }
    this.setState({ status: 'failed', runId, error: message, result, handoff: undefined })
    this.emit('result', { runId, result })
    void this.options.sidecar.taskCancel(runId).catch(() => undefined)
  }

  private onSidecarExit(info: any): void {
    this.stopHandoffWatch()
    this.clearStartupWatch('task.startup.sidecar_exit', { runId: this.currentRunId ?? '' })
    this.emit('sidecar-exit', info)
    if (this.currentRunId && this.cancelledRunId === this.currentRunId) {
      const runId = this.currentRunId
      const result: BrowserTaskResult = {
        status: 'cancelled',
        summary: '任务已取消。',
        unverified: ['cancelled by user'],
      }
      this.currentRunId = undefined
      this.cancelledRunId = undefined
      this.currentRequest = undefined
      this.handoffArmed = false
      void this.policy?.stop().catch(() => undefined)
      const waiter = this.waiters.get(runId)
      if (waiter) {
        clearTimeout(waiter.timer)
        this.waiters.delete(runId)
        waiter.resolve(result)
      }
      this.setState({ status: 'cancelled', runId, result, handoff: undefined })
      this.emit('result', { runId, result })
      return
    }
    if (this.currentRunId && (this.state.status === 'running' || this.state.status === 'starting')) {
      this.failActiveRun(this.currentRunId, '浏览器引擎进程已退出，本轮已停止。')
    }
  }

  private setState(patch: Partial<BrowserHostState>): void {
    this.state = { ...this.state, ...patch }
    this.options.onState?.(this.state)
    this.emit('state', this.state)
  }
}

function normalizeStatus(status: string): BrowserTaskStatus {
  if (status === 'completed' || status === 'partial' || status === 'failed' || status === 'cancelled' || status === 'blocked') {
    return status
  }
  return 'running'
}

/** The captured wall URL, so the panel can show the page the user must clear. */
export function handoffUrlFromResult(result: BrowserTaskResult): string | undefined {
  return (result.evidence ?? [])
    .map((item) => item.url)
    .find((url) => /captcha|login|signin|sign-in|verify|verification|challenge|wappass/i.test(url))
}

const LOGIN_STRONG =
  /需要登录|请登录|要求登录|登录后(?:才能|继续|查看|使用)|登录以继续|登录查看更多|login (?:is )?required|requires? (?:a )?(?:login|sign-in)|sign in to continue|please (?:log in|sign in)|you must (?:log in|sign in)/i
const CAPTCHA_STRONG =
  /请完成.{0,8}(验证|验证码)|请输入.{0,6}验证码|拖动.{0,8}滑块|点击.{0,8}验证|需要.{0,6}(验证码|人机验证|滑块验证)|请通过.{0,8}(验证|人机验证)|verification (?:is )?required|captcha (?:is )?required|(?:complete|solve) the (?:captcha|verification)/i
const MFA_STRONG = /短信验证|多因素|两步验证|输入验证码|verification code|two-factor|\bmfa\b/i
const PAYMENT_STRONG =
  /支付方式|支付页面|完成支付|支付环节|付款|收银台|确认订单|提交订单|place\s*order|payment\s*(method|page|details|information)|checkout\s*(page|confirmation)/i
const CONSENT_STRONG = /同意|授权同意|consent/i
// Negative phrases ("no login needed", "不需要验证") describe the absence of a
// wall; strip them before looking for a wall signal.
const NEGATED_WALL =
  /(?:does\s+not|doesn['’]t|no|not|never|无需|不需要|不用|免)\s*(?:require|need|needed|a|an)?\s*(?:login|log\s*in|sign[-\s]?in|authentication|验证码|人机验证|验证|登录)/gi

/** A blocked agent result usually means a wall the user must clear. */
export function handoffFromBrowserResult(result: BrowserTaskResult): BrowserHandoff | null {
  if (result.status !== 'blocked' && result.status !== 'partial') return null
  const reason = String(result.blocked_reason ?? '')
  const text = `${result.summary ?? ''} ${(result.unverified ?? []).join(' ')}`
  const positiveText = text.replace(NEGATED_WALL, ' ')
  const blocked = result.status === 'blocked'
  // Partial summaries often describe page text ("the author...", "no login
  // needed"). Only an explicit requirement phrase counts there; a blocked
  // result can use the broader wording.
  const login =
    reason === 'LOGIN_REQUIRED' ||
    (blocked ? /登录|login|sign in|sign-in/i.test(positiveText) : LOGIN_STRONG.test(positiveText))
  const captcha =
    reason === 'CAPTCHA' ||
    (blocked
      ? /验证码|captcha|人机验证|滑块|安全验证|security verification|human verification|challenge|waf/i.test(positiveText)
      : CAPTCHA_STRONG.test(positiveText))
  const mfa = reason === 'MFA' || (blocked ? /短信验证|多因素|mfa|two-factor/i.test(positiveText) : MFA_STRONG.test(positiveText))
  const payment = reason === 'PAYMENT' || PAYMENT_STRONG.test(text)
  const consent = reason === 'CONSENT' || CONSENT_STRONG.test(text)

  if (captcha) {
    return { reason: 'CAPTCHA', message: '页面要求安全验证（滑块/人机验证）。请在右侧浏览器完成验证，然后点“继续”。' }
  }
  if (login) {
    return { reason: 'LOGIN_REQUIRED', message: '页面要求登录。请在右侧浏览器完成登录，然后点“继续”。' }
  }
  if (mfa) {
    return { reason: 'MFA', message: '需要短信或多因素验证。请在右侧浏览器完成验证，然后点“继续”。' }
  }
  if (payment) {
    return { reason: 'PAYMENT', message: '任务到达支付环节。请在右侧浏览器确认并完成操作，然后点“继续”。' }
  }
  if (consent) {
    return { reason: 'CONSENT', message: '页面要求确认授权。请在右侧浏览器完成确认，然后点“继续”。' }
  }
  if (result.status === 'blocked') {
    return { reason: 'AMBIGUITY', message: '任务需要你在右侧浏览器完成操作，然后点“继续”。' }
  }
  return null
}

function normalizeBrowserUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return 'about:blank'
  if (/^(https?:\/\/|about:|chrome:)/i.test(trimmed)) return trimmed
  return `https://${trimmed}`
}
