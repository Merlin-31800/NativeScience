import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'bun:test'
import { BrowserHost, handoffFromBrowserResult } from '../../src/main/browser/BrowserHost'
import { BrowserCache } from '../../src/main/browser/browserCache'
import { cacheKey, planFastTask } from '../../src/main/browser/fastTask'
import type { BrowserFrame } from '../../src/shared/browserAgent'

class FakeSidecar extends EventEmitter {
  starts: any[] = []
  cancels: string[] = []
  shutdowns = 0
  prewarmCalls = 0
  readyCalls = 0
  warmupReady = true
  readyAfterCalls = 0
  failStart = false
  private count = 0

  async prewarm(): Promise<{ ok: boolean; ready: boolean }> {
    this.prewarmCalls += 1
    return { ok: true, ready: false }
  }

  async browserReady(): Promise<{ ready: boolean; starting: boolean }> {
    this.readyCalls += 1
    const ready = this.warmupReady || this.readyCalls > this.readyAfterCalls
    return { ready, starting: !ready }
  }

  async taskStart(params: any): Promise<{ runId: string }> {
    this.starts.push(params)
    if (this.failStart) throw new Error('sidecar refused the task')
    this.count += 1
    return { runId: `run-${this.count}` }
  }

  async taskCancel(runId: string): Promise<{ ok: boolean }> {
    this.cancels.push(runId)
    return { ok: true }
  }

  async shutdown(): Promise<void> {
    this.shutdowns += 1
  }
}

class FakeBrowser {
  started = false
  stopped = false
  async start(): Promise<{ cdpUrl: string; port: number }> {
    this.started = true
    return { cdpUrl: 'http://127.0.0.1:9222', port: 9222 }
  }
  async stop(): Promise<void> {
    this.stopped = true
  }
}

class FakeMirror {
  started = false
  stopped = false
  inputs: any[] = []
  navigated: string[] = []
  selects: Array<{ selector: string; value: string }> = []
  downloadPath?: string
  onFrame?: (frame: BrowserFrame) => void
  async start(onFrame: (frame: BrowserFrame) => void): Promise<void> {
    this.started = true
    this.onFrame = onFrame
  }
  async stop(): Promise<void> {
    this.stopped = true
  }
  async setDownloadBehavior(path: string): Promise<void> {
    this.downloadPath = path
  }
  async navigate(url: string): Promise<void> {
    this.navigated.push(url)
  }
  enableDialogs(): void {}
  disableDialogs(): void {}
  async reload(): Promise<void> {
    this.reloads += 1
  }
  reloads = 0
  async dispatchInput(input: any): Promise<void> {
    this.inputs.push(input)
  }
  async resolveSelector(_selector: string) {
    return { x: 10, y: 20, tag: 'BUTTON', text: '' }
  }
  async selectOption(selector: string, value: string): Promise<void> {
    this.selects.push({ selector, value })
  }
  async screenshot(): Promise<string> {
    return 'jpeg'
  }
  evaluateResult: unknown = 'value'
  async evaluate<T = unknown>(expression?: string): Promise<T> {
    if (String(expression || '').includes('readyState')) return 'complete' as T
    return (this.evaluateResult ?? 'value') as T
  }
}

function makeHost(handoffProbe?: () => Promise<any>, startupTimeoutMs?: number, overrides: Record<string, any> = {}) {
  const sidecar = new FakeSidecar()
  const browser = new FakeBrowser()
  const mirror = new FakeMirror()
  let connectionClosed = false
  const connectionMethods: string[] = []
  const frames: BrowserFrame[] = []
  const states: any[] = []
  const events: any[] = []
  const evidence: Array<{ runId: string; result: any }> = []

  const host = new BrowserHost({
    sidecar: sidecar as any,
    dataDir: 'C:\\data',
    ...(startupTimeoutMs !== undefined ? { startupTimeoutMs } : {}),
    browserFactory: () => browser as any,
    connect: async () => ({
      connection: {
        send: async (method: string) => {
          connectionMethods.push(method)
          return {}
        },
        onEvent: () => () => undefined,
        close: () => {
          connectionClosed = true
        },
      },
      target: { url: 'https://example.com', title: 'Example' },
    }) as any,
    mirrorFactory: () => mirror as any,
    modelConfig: async () => ({
      model: 'deepseek-v4-pro',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-test',
      reasoningEffort: 'none',
    }),
    ...(handoffProbe ? { handoffProbe } : {}),
    evidenceWriter: async (runId, result) => {
      evidence.push({ runId, result })
    },
    onFrame: (frame) => frames.push(frame),
    onState: (state) => states.push(state),
    onEvent: (event) => events.push(event),
    ...overrides,
  })

  return { host, sidecar, browser, mirror, frames, states, events, evidence, connectionMethods, isConnectionClosed: () => connectionClosed }
}

describe('handoff classification', () => {
  it('does not treat hotel checkin/checkout params as a payment step', () => {
    const handoff = handoffFromBrowserResult({
      status: 'blocked',
      summary: 'Booking.com WAF challenge; URL has checkin/checkout params; no results',
      evidence: [],
    })
    expect(handoff?.reason).toBe('CAPTCHA')
  })

  it('still detects a real payment page', () => {
    const handoff = handoffFromBrowserResult({
      status: 'blocked',
      summary: '请到收银台完成支付后再继续',
      evidence: [],
    })
    expect(handoff?.reason).toBe('PAYMENT')
  })

  it('does not turn ordinary partial text into a login or captcha wall', () => {
    expect(
      handoffFromBrowserResult({
        status: 'partial',
        summary: 'The author of this article is Jane; 3 of 5 items verified',
        evidence: [],
      })
    ).toBeNull()
    expect(
      handoffFromBrowserResult({
        status: 'partial',
        summary: 'Read 2 results; no login needed',
        evidence: [],
      })
    ).toBeNull()
    expect(
      handoffFromBrowserResult({
        status: 'partial',
        summary: 'Challenge accepted: the page is a public forum thread',
        evidence: [],
      })
    ).toBeNull()
    expect(
      handoffFromBrowserResult({
        status: 'partial',
        summary: '页面要求登录后才能查看订单',
        evidence: [],
      })?.reason
    ).toBe('LOGIN_REQUIRED')

    expect(
      handoffFromBrowserResult({
        status: 'partial',
        summary: 'This page does not require login',
        evidence: [],
      })
    ).toBeNull()
    expect(
      handoffFromBrowserResult({
        status: 'partial',
        summary: 'The page says no login is required',
        evidence: [],
      })
    ).toBeNull()
    expect(
      handoffFromBrowserResult({
        status: 'partial',
        summary: 'Read the docs; the API requires authentication',
        evidence: [],
      })
    ).toBeNull()
    expect(
      handoffFromBrowserResult({
        status: 'partial',
        summary: '已读取 3 条，页面提到人机验证的科普内容',
        evidence: [],
      })
    ).toBeNull()
    expect(
      handoffFromBrowserResult({
        status: 'partial',
        summary: 'how to solve a captcha',
        evidence: [],
      })
    ).toBeNull()
  })
})

describe('BrowserHost', () => {
  it('starts browser, mirror and sidecar task; resolves the result', async () => {
    const { host, sidecar, browser, mirror, frames, evidence } = makeHost()

    const started = await host.startTask({ goal: 'tell me the price' })
    expect(started.runId).toBe('run-1')
    expect(browser.started).toBe(true)
    expect(mirror.started).toBe(true)
    expect(sidecar.starts[0]).toMatchObject({
      goal: 'tell me the price',
      cdpUrl: 'http://127.0.0.1:9222',
      maxSteps: 30,
      timeoutSeconds: 300,
      modelConfig: { model: 'deepseek-v4-pro', reasoningEffort: 'none' },
    })
    expect(host.getState()).toMatchObject({ status: 'running', runId: 'run-1', url: 'https://example.com' })

    const waiting = host.waitForResult('run-1')
    sidecar.emit('task.result', {
      runId: 'run-1',
      result: {
        status: 'completed',
        summary: 'price 399',
        evidence: [{ url: 'https://example.com' }],
      },
    })
    await expect(waiting).resolves.toMatchObject({ status: 'completed', summary: 'price 399' })
    expect(host.getState().status).toBe('completed')
    expect(evidence).toHaveLength(1)
    expect(evidence[0]).toMatchObject({ runId: 'run-1', result: { status: 'completed' } })

    mirror.onFrame?.({ data: 'frame' })
    expect(frames).toEqual([{ data: 'frame' }])
  })

  it('rejects a second run while one is active and cancels the current run', async () => {
    const { host, sidecar } = makeHost()
    await host.startTask({ goal: 'one' })
    await expect(host.startTask({ goal: 'two' })).rejects.toThrow(/browser task is (still running|already running)/)

    await expect(host.cancelTask()).resolves.toBe(true)
    expect(sidecar.cancels).toEqual(['run-1'])
  })

  it('cancels a sidecar run that reports starting after task.start', async () => {
    const { host, sidecar, connectionMethods } = makeHost()
    await host.startTask({ goal: 'one' })
    const waiting = host.waitForResult('run-1', 5_000)

    sidecar.emit('task.event', { runId: 'run-1', phase: 'starting' })
    expect(host.getState().status).toBe('starting')
    connectionMethods.length = 0

    await expect(host.cancelTask()).resolves.toBe(true)
    expect(sidecar.cancels).toContain('run-1')
    expect(host.getState().status).toBe('cancelled')
    // Keep the read-only policy until the sidecar acknowledges the cancel.
    expect(connectionMethods).not.toContain('Fetch.disable')

    sidecar.emit('task.event', { runId: 'run-1', phase: 'agent_run' })
    expect(host.getState().status).toBe('cancelled')
    await expect(host.startTask({ goal: 'two' })).rejects.toThrow('still running')

    sidecar.emit('task.result', {
      runId: 'run-1',
      result: { status: 'completed', summary: 'done', evidence: [{ url: 'https://example.com' }] },
    })
    await expect(waiting).resolves.toMatchObject({ status: 'cancelled' })
    expect(host.getState().status).toBe('cancelled')
    await host.shutdown()
  })

  it('settles a waiting tool when the sidecar exits', async () => {
    const { host, sidecar } = makeHost()
    await host.startTask({ goal: 'one' })
    const waiting = host.waitForResult('run-1', 5_000)
    sidecar.emit('exit', { code: 1, signal: null })
    await expect(waiting).resolves.toMatchObject({
      status: 'failed',
      summary: expect.stringContaining('进程已退出'),
    })
    expect(host.getState().status).toBe('failed')
  })

  it('does not rewrite a completed task when the sidecar restarts', async () => {
    const { host, sidecar } = makeHost()
    await host.startTask({ goal: 'one' })
    sidecar.emit('task.result', {
      runId: 'run-1',
      result: { status: 'completed', summary: 'done', evidence: [{ url: 'https://example.com' }] },
    })
    sidecar.emit('restarting', { reason: 'idle crash' })
    expect(host.getState().status).toBe('completed')
  })

  it('shuts down browser, mirror, connection and sidecar', async () => {
    const { host, sidecar, browser, mirror, isConnectionClosed } = makeHost()
    await host.startTask({ goal: 'one' })
    await host.shutdown()
    expect(sidecar.shutdowns).toBe(1)
    expect(browser.stopped).toBe(true)
    expect(mirror.stopped).toBe(true)
    expect(isConnectionClosed()).toBe(true)
    expect(host.getState().status).toBe('idle')
  })

  it('rejects a plan while a task is running, then executes it after the result', async () => {
    const { host, sidecar, mirror, connectionMethods } = makeHost()
    await host.startTask({ goal: 'one' })

    await expect(
      host.executePlan({ steps: [{ action: 'click', target: { selector: '#x' } }], submit: null }, true)
    ).rejects.toThrow('browser task is running')

    sidecar.emit('task.result', {
      runId: 'run-1',
      result: { status: 'completed', summary: 'done', evidence: [{ url: 'https://example.com' }] },
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    connectionMethods.length = 0

    await host.executePlan({ steps: [{ action: 'click', target: { selector: '#x' } }], submit: null }, true)
    expect(mirror.inputs).toContainEqual({ type: 'click', x: 10, y: 20 })
    // An approved plan runs in manual mode; do not silently re-enable the read-only policy.
    expect(connectionMethods).not.toContain('Fetch.enable')

    await expect(host.executePlan({ steps: [], submit: null }, false)).rejects.toThrow('requires approval')
  })

  it('locks the browser slot while an approved plan is executing', async () => {
    const { host, sidecar } = makeHost()
    await host.startTask({ goal: 'one' })
    sidecar.emit('task.result', {
      runId: 'run-1',
      result: { status: 'completed', summary: 'done', evidence: [{ url: 'https://example.com' }] },
    })
    await new Promise((resolve) => setTimeout(resolve, 0))

    const plan = host.executePlan(
      { steps: [{ action: 'click', target: { selector: '#x' } }], submit: null },
      true
    )
    await expect(host.startTask({ goal: 'two' })).rejects.toThrow('plan is executing')
    await expect(
      host.activateTarget('other-tab')
    ).rejects.toThrow('plan is executing')
    await expect(plan).resolves.toMatchObject({ executed: 1 })
  })

  it('rejects a plan while the page is waiting for the user to log in', async () => {
    const { host, mirror } = makeHost(async () => ({ reason: 'LOGIN_REQUIRED', message: 'need login' }))
    await host.startTask({ goal: 'check orders' })
    mirror.onPageNavigated?.()
    await host.pollHandoff()
    expect(host.getState().status).toBe('waiting_user')
    await expect(
      host.executePlan({ steps: [{ action: 'click', target: { selector: '#x' } }], submit: null }, true)
    ).rejects.toThrow('waiting for the user')
    expect(mirror.inputs).toHaveLength(0)
    await host.shutdown()
  })

  it('cancels a task that is still starting', async () => {
    let resolveStart!: (value: any) => void
    const startPromise = new Promise((resolve) => {
      resolveStart = resolve
    })
    const { host, sidecar } = makeHost(undefined, undefined, {
      browserFactory: () =>
        ({
          start: () => startPromise,
          stop: async () => undefined,
        }) as any,
    })
    const starting = host.startTask({ goal: 'slow start' })
    await expect(host.cancelTask()).resolves.toBe(true)
    resolveStart({ cdpUrl: 'http://127.0.0.1:9222', port: 9222 })
    await expect(starting).rejects.toThrow('browser task cancelled')
    expect(host.getState().status).toBe('cancelled')
    expect(sidecar.starts).toHaveLength(0)
  })

  it('does not answer a GitHub license question from a star cache', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'nexus-cache-target-'))
    try {
      const cache = new BrowserCache(dir)
      await cache.init()
      const starGoal = '看下 https://github.com/facebook/react 的 star'
      const plan = planFastTask(starGoal, true)!
      cache.set({
        key: cacheKey(plan),
        url: plan.url,
        kind: plan.kind,
        data: { stars: '230k', forks: '47k', release: 'v19' },
        evidence: [],
        fetchedAt: Date.now(),
        ttlMs: 60_000,
      })
      const { host, sidecar } = makeHost(undefined, undefined, { cache })
      const started = await host.startTask({
        goal: '打开 https://github.com/facebook/react 的 license 是什么',
      })
      expect(started.runId).toBe('run-1')
      expect(sidecar.starts).toHaveLength(1)
      await host.shutdown()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('releases the read-only policy when a task finishes', async () => {
    const { host, sidecar, connectionMethods } = makeHost()
    await host.startTask({ goal: 'one' })
    connectionMethods.length = 0
    sidecar.emit('task.result', {
      runId: 'run-1',
      result: { status: 'completed', summary: 'done', evidence: [{ url: 'https://example.com' }] },
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(connectionMethods).toContain('Fetch.disable')
  })

  it('releases the read-only policy when the sidecar refuses the task', async () => {
    const { host, sidecar, connectionMethods } = makeHost()
    sidecar.failStart = true
    await expect(host.startTask({ goal: 'one' })).rejects.toThrow('sidecar refused')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(connectionMethods).toContain('Fetch.disable')
    expect(host.getState().status).toBe('failed')
  })

  it('pauses for login handoff, returns blocked to the waiter, and resumes', async () => {
    const { host, sidecar, mirror } = makeHost(async () => ({
      reason: 'LOGIN_REQUIRED',
      message: 'need login',
    }))
    await host.startTask({ goal: 'check orders' })
    const waiting = host.waitForResult('run-1')

    // The handoff probe only runs after this run navigated, so the previous
    // task's page cannot pause a fresh task.
    mirror.onPageNavigated?.()
    await host.pollHandoff()
    expect(host.getState()).toMatchObject({
      status: 'waiting_user',
      handoff: { reason: 'LOGIN_REQUIRED' },
    })
    await expect(waiting).resolves.toMatchObject({
      status: 'blocked',
      blocked_reason: 'LOGIN_REQUIRED',
    })
    expect(sidecar.cancels).toContain('run-1')

    const resumed = await host.resume()
    expect(resumed.runId).toBe('run-2')
    expect(sidecar.starts[1].goal).toContain('用户已完成登录')
    await host.shutdown()
  })

  it('does not probe the previous page before this run navigates', async () => {
    const { host } = makeHost(async () => ({ reason: 'LOGIN_REQUIRED', message: 'need login' }))
    await host.startTask({ goal: 'fresh task' })
    await host.pollHandoff()
    expect(host.getState().status).toBe('running')
    expect(host.getState().handoff).toBeUndefined()
    await host.shutdown()
  })

  it('does not re-enable the read-only policy when switching tabs during handoff', async () => {
    const secondConnectionMethods: string[] = []
    const { host } = makeHost(
      async () => ({ reason: 'LOGIN_REQUIRED', message: 'need login' }),
      undefined,
      {
        fetchTargets: async () => [
          {
            id: 'login-tab',
            type: 'page',
            webSocketDebuggerUrl: 'ws://login-tab',
            url: 'https://login.test',
            title: 'Login',
          },
        ],
        openConnection: async () =>
          ({
            send: async (method: string) => {
              secondConnectionMethods.push(method)
              return {}
            },
            onEvent: () => () => undefined,
            close: () => undefined,
          }) as any,
        mirrorFactory: () => new FakeMirror() as any,
      }
    )
    await host.startTask({ goal: 'check orders' })
    ;(host as any).mirror.onPageNavigated?.()
    await host.pollHandoff()
    expect(host.getState().status).toBe('waiting_user')

    secondConnectionMethods.length = 0
    await host.activateTarget('login-tab')
    expect(secondConnectionMethods).not.toContain('Fetch.enable')
    await host.shutdown()
  })

  it('arms handoff detection after the agent tab is followed', async () => {
    const { host, sidecar } = makeHost(async () => ({ reason: 'LOGIN_REQUIRED', message: 'need login' }), undefined, {
      fetchTargets: async () => [
        {
          id: 'agent-tab',
          type: 'page',
          webSocketDebuggerUrl: 'ws://agent-tab',
          url: 'https://login.test/signin',
          title: 'Sign in',
        },
      ],
      openConnection: async () =>
        ({
          send: async () => ({}),
          onEvent: () => () => undefined,
          close: () => undefined,
        }) as any,
      mirrorFactory: () => new FakeMirror() as any,
    })
    await host.startTask({ goal: 'login wall' })
    sidecar.emit('task.event', { runId: 'run-1', phase: 'tab', targetId: 'agent-tab' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    await host.pollHandoff()
    expect(host.getState()).toMatchObject({
      status: 'waiting_user',
      handoff: { reason: 'LOGIN_REQUIRED' },
    })
    await host.shutdown()
  })

  it('detects a payment page while the task is running', async () => {
    const { host, mirror, sidecar } = makeHost()
    mirror.evaluateResult = { login: false, captcha: false, payment: true }
    await host.startTask({ goal: 'checkout' })
    mirror.onPageNavigated?.()
    await host.pollHandoff()
    expect(host.getState()).toMatchObject({
      status: 'waiting_user',
      handoff: { reason: 'PAYMENT' },
    })
    expect(sidecar.cancels).toContain('run-1')
    await host.shutdown()
  })

  it('answers from cache without starting Chrome', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'nexus-cache-first-'))
    try {
      const cache = new BrowserCache(dir)
      await cache.init()
      const goal = '打开 https://search.bilibili.com/all?keyword=S16&order=click 取前 2 个视频'
      const plan = planFastTask(goal, true)!
      cache.set({
        key: cacheKey(plan),
        url: plan.url,
        kind: plan.kind,
        data: [
          { title: 'v1', up: 'u1', play: '1万', link: 'https://www.bilibili.com/video/BV1' },
        ],
        evidence: [],
        fetchedAt: Date.now(),
        ttlMs: 60_000,
      })
      const { host, sidecar } = makeHost(undefined, undefined, {
        cache,
        browserFactory: () => {
          throw new Error('chrome should not start for a cache hit')
        },
      })
      const started = await host.startTask({ goal })
      expect(started.runId.startsWith('fast-')).toBe(true)
      expect(host.getState().status).toBe('completed')
      expect(sidecar.starts).toHaveLength(0)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('surfaces a blocked captcha result as a user handoff', async () => {
    const { host, sidecar, mirror } = makeHost()
    await host.startTask({ goal: 'search baidu' })

    sidecar.emit('task.result', {
      runId: 'run-1',
      result: {
        status: 'blocked',
        summary: '百度返回了安全验证（滑块验证码）页面，无法到达搜索结果页。',
        blocked_reason: null,
        evidence: [{ url: 'https://wappass.baidu.com/static/captcha/tuxing_v2.html' }],
        unverified: [],
      },
    })

    expect(host.getState()).toMatchObject({
      status: 'waiting_user',
      handoff: { reason: 'CAPTCHA' },
    })
    expect(host.getState().handoff?.message).toContain('完成验证')
    expect(mirror.navigated).toContain('https://wappass.baidu.com/static/captcha/tuxing_v2.html')
    await host.shutdown()
  })

  it('aborts a task whose browser engine has not started within the budget', async () => {
    const { host, sidecar } = makeHost(undefined, 30)
    await host.startTask({ goal: 'slow engine' })
    const waiting = host.waitForResult('run-1')

    await expect(waiting).resolves.toMatchObject({
      status: 'failed',
      unverified: ['browser engine startup timeout'],
    })
    expect(host.getState().status).toBe('failed')
    expect(host.getState().error).toContain('启动超过')
    expect(sidecar.cancels).toContain('run-1')
    await host.shutdown()
  })

  it('answers a URL-addressed search from the fast path and caches it', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'nexus-host-cache-'))
    try {
      const cache = new BrowserCache(dir)
      await cache.init()
      const { host, sidecar, mirror } = makeHost(undefined, undefined, { cache })
      mirror.evaluateResult = [
        { title: 'v1', up: 'u1', play: '1万', link: 'https://www.bilibili.com/video/BV1' },
        { title: 'v2', up: 'u2', play: '2万', link: 'https://www.bilibili.com/video/BV2' },
      ]
      const goal = '打开 https://search.bilibili.com/all?keyword=S16&order=click 取前 2 个视频'

      const first = await host.startTask({ goal })
      expect(first.runId.startsWith('fast-')).toBe(true)
      expect(sidecar.starts).toHaveLength(0)
      expect(host.getState().status).toBe('completed')
      expect(host.getState().result?.evidence).toHaveLength(2)
      expect(cache.stats().entries).toBe(1)

      const second = await host.startTask({ goal })
      expect(second.runId.startsWith('fast-')).toBe(true)
      expect(cache.stats().hits + cache.stats().staleHits).toBeGreaterThanOrEqual(1)
      await host.shutdown()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('keeps the startup timeout result when the sidecar answers the cancel', async () => {
    const { host, sidecar } = makeHost(undefined, 30)
    await host.startTask({ goal: 'slow engine' })
    const result = await host.waitForResult('run-1')
    expect(result.status).toBe('failed')

    sidecar.emit('task.result', {
      runId: 'run-1',
      result: { status: 'cancelled', summary: 'cancelled by user', unverified: ['run cancelled'] },
    })
    sidecar.emit('task.event', { runId: 'run-1', phase: 'cancelled' })

    // The agent must hear "engine startup timed out", never "the user cancelled".
    expect(host.getState().status).toBe('failed')
    expect(host.getState().result?.summary).toContain('启动超过')
    await host.shutdown()
  })

  it('waits for a cold engine warm-up before starting the sidecar task', async () => {
    const { host, sidecar } = makeHost()
    const started = await host.startTask({ goal: 'warmup test' })
    expect(started.runId).toBe('run-1')
    expect(sidecar.prewarmCalls).toBeGreaterThan(0)
    expect(sidecar.readyCalls).toBeGreaterThan(0)
    await host.shutdown()
  })

  it('waits through a still-warming engine instead of failing at 30s', async () => {
    const { host, sidecar } = makeHost()
    sidecar.warmupReady = false
    sidecar.readyAfterCalls = 2
    const started = await host.startTask({ goal: 'warmup wait test' })
    expect(started.runId).toBe('run-1')
    expect(sidecar.readyCalls).toBeGreaterThanOrEqual(3)
    await host.shutdown()
  })

  it('falls back to the agent when the fast path returns no rows', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'nexus-fallback-cache-'))
    try {
      const cache = new BrowserCache(dir)
      await cache.init()
      const { host, sidecar, mirror } = makeHost(undefined, undefined, { cache })
      mirror.evaluateResult = []
      const started = await host.startTask({
        goal: '打开 https://search.bilibili.com/all?keyword=zzzz-no-result&order=click 取前 3 个视频',
      })
      expect(started.runId).toBe('run-1')
      expect(sidecar.starts).toHaveLength(1)
      await host.shutdown()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reconnects once when the mirrored CDP connection is stale', async () => {
    let connects = 0
    const { host, sidecar } = makeHost(undefined, undefined, {
      connect: async () => {
        connects += 1
        const first = connects === 1
        return {
          connection: {
            send: async (method: string) => {
              if (first && method === 'Fetch.enable') throw new Error('CDP timeout: Fetch.enable')
              return {}
            },
            onEvent: () => () => undefined,
            close: () => undefined,
          },
          target: { url: 'https://a.test', title: 'A' },
        }
      },
    })
    await host.startTask({ goal: 'reconnect test' })
    expect(connects).toBe(2)
    expect(sidecar.starts).toHaveLength(1)
    await host.shutdown()
  })

  it('follows the agent tab so the pane shows the page being worked on', async () => {
    const agentMirror = new FakeMirror()
    const opened: string[] = []
    const { host, sidecar } = makeHost(undefined, undefined, {
      fetchTargets: async () => [
        {
          id: 'agent-tab',
          type: 'page',
          webSocketDebuggerUrl: 'ws://agent-tab',
          url: 'https://search.bilibili.com/all?keyword=S16',
          title: 'S16 英雄联盟-哔哩哔哩',
        },
      ],
      openConnection: async (wsUrl: string) => {
        opened.push(wsUrl)
        return {
          send: async () => ({}),
          onEvent: () => () => undefined,
          close: () => undefined,
        } as any
      },
      mirrorFactory: () => agentMirror as any,
    })
    await host.startTask({ goal: 'search bilibili' })

    sidecar.emit('task.event', {
      runId: 'run-1',
      phase: 'tab',
      targetId: 'agent-tab',
      url: 'https://search.bilibili.com/all?keyword=S16',
      title: 'S16 英雄联盟-哔哩哔哩',
    })
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(opened).toEqual(['ws://agent-tab'])
    expect(agentMirror.started).toBe(true)
    expect(host.getState().url).toBe('https://search.bilibili.com/all?keyword=S16')
    await host.shutdown()
  })
})
