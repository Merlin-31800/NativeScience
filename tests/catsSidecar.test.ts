import { describe, it, expect, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import {
  CatsSidecarManager,
  type CatsBridgeRequest,
  type CatsBridgeResponse,
  type CatsChildProcessLike,
  type CatsSseEventPayload,
  type CatsSseErrorPayload,
  type CatsSseSink,
} from '../src/main/cats/CatsSidecarManager'

class FakeChild extends EventEmitter implements CatsChildProcessLike {
  pid = 4242
  stdout = new Readable({ read() {} })
  stderr = new Readable({ read() {} })
  killed = false
  kill(): boolean {
    this.killed = true
    return true
  }
  pushStdout(line: string): void {
    this.stdout.push(`${line}\n`)
  }
  pushStderr(line: string): void {
    this.stderr.push(line)
  }
  emitExit(code: number | null = 0): void {
    this.emit('exit', code, null)
  }
}

interface FetchCall {
  url: string
  init: RequestInit | undefined
}

type FetchHandler = (url: string, init: RequestInit | undefined) => Response | Promise<Response>

function makeFetch(handler: FetchHandler) {
  const calls: FetchCall[] = []
  const fn = vi.fn(async (input: any, init?: RequestInit) => {
    calls.push({ url: String(input), init })
    return await handler(String(input), init)
  })
  return { fetch: fn as unknown as typeof fetch, calls, mock: fn }
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function headerOf(init: RequestInit | undefined, name: string): string | undefined {
  const headers = (init?.headers ?? {}) as Record<string, string>
  const key = Object.keys(headers).find(candidate => candidate.toLowerCase() === name.toLowerCase())
  return key ? headers[key] : undefined
}

function sessionOk(token = 'tok_1', csrf = 'csrf_1'): Response {
  return jsonResponse(200, { token, csrf_token: csrf, csrf, session: { id: 'sess-1' }, trace: {} })
}

function createHarness(
  handler: FetchHandler,
  overrides: Partial<ConstructorParameters<typeof CatsSidecarManager>[0]> = {}
) {
  const children: FakeChild[] = []
  const spawnMock = vi.fn(() => {
    const child = new FakeChild()
    children.push(child)
    return child
  })
  const { fetch, calls, mock: fetchMock } = makeFetch(handler)
  const killTreeFn = vi.fn(async () => undefined)
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const manager = new CatsSidecarManager({
    dataDir: 'D:\\Temp\\cats-test-data',
    configPath: 'D:\\Temp\\cats-test-data\\agent-config.json',
    scriptPath: 'D:\\repo\\nexus-agent-main\\sidecar\\cats_host.py',
    catsRepoPath: 'D:\\workspace\\nexuscode\\cats',
    spawnFn: spawnMock,
    fetchFn: fetch,
    killTreeFn,
    logger,
    ...overrides,
  })
  return { manager, children, spawnMock, calls, fetchMock, killTreeFn, logger }
}

async function startReady(harness: ReturnType<typeof createHarness>, port = 51999): Promise<FakeChild> {
  const started = harness.manager.ensureStarted()
  const child = harness.children[0]
  expect(child).toBeTruthy()
  child.pushStdout(JSON.stringify({ event: 'cats_ready', port }))
  const status = await started
  expect(status.state).toBe('ready')
  return child
}

function makeSseSink() {
  const events: CatsSseEventPayload[] = []
  const errors: CatsSseErrorPayload[] = []
  const sink: CatsSseSink = {
    send: vi.fn((channel: string, payload: unknown) => {
      if (channel === 'cats:sse-event') events.push(payload as CatsSseEventPayload)
      else if (channel === 'cats:sse-error') errors.push(payload as CatsSseErrorPayload)
    }),
    isDestroyed: () => false,
  }
  return { sink, events, errors }
}

function makeEventStream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c
    },
  })
  const encoder = new TextEncoder()
  return {
    response: () =>
      new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    push: (text: string) => controller.enqueue(encoder.encode(text)),
    close: () => controller.close(),
  }
}

async function flushAsync(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i++) await new Promise(resolve => setTimeout(resolve, 0))
}

describe('CatsSidecarManager', () => {
  it('spawns cats_host.py with isolated env vars and acquires the owner session in the main process', async () => {
    const harness = createHarness(() => sessionOk())
    expect(harness.manager.getStatus()).toEqual({ state: 'stopped' })

    const child = await startReady(harness, 51234)

    expect(harness.spawnMock).toHaveBeenCalledTimes(1)
    const [command, args, spawnOptions] = harness.spawnMock.mock.calls[0] as unknown as [
      string,
      string[],
      { env: NodeJS.ProcessEnv; stdio: string[]; windowsHide: boolean },
    ]
    expect(command).toBe('D:\\workspace\\nexuscode\\cats\\.venv\\Scripts\\python.exe')
    expect(args).toEqual(['D:\\repo\\nexus-agent-main\\sidecar\\cats_host.py'])
    expect(spawnOptions.env.CATS_REPO_PATH).toBe('D:\\workspace\\nexuscode\\cats')
    expect(spawnOptions.env.CATS_DATA_DIR).toBe('D:\\Temp\\cats-test-data')
    expect(spawnOptions.env.CATS_HOST_CONFIG_PATH).toBe('D:\\Temp\\cats-test-data\\agent-config.json')
    expect(spawnOptions.env.TEMP).toBe('D:\\Temp')
    expect(spawnOptions.env.TMP).toBe('D:\\Temp')
    expect(spawnOptions.env.CATS_ALLOWED_ORIGINS).toBe('http://localhost:5173')
    expect(spawnOptions.env.PYTHONUNBUFFERED).toBe('1')
    expect(spawnOptions.windowsHide).toBe(true)
    expect(spawnOptions.stdio).toEqual(['ignore', 'pipe', 'pipe'])

    expect(harness.manager.getStatus()).toEqual({
      state: 'ready',
      port: 51234,
      baseUrl: 'http://127.0.0.1:51234',
    })
    expect(JSON.stringify(harness.manager.getStatus())).not.toContain('tok_1')
    expect(JSON.stringify(harness.manager.getStatus())).not.toContain('csrf_1')

    expect(harness.calls).toHaveLength(1)
    expect(harness.calls[0].url).toBe('http://127.0.0.1:51234/api/cats/auth/session')
    expect(harness.calls[0].init?.method).toBe('POST')
    expect(headerOf(harness.calls[0].init, 'origin')).toBe('http://localhost:5173')
    expect(harness.calls[0].init?.body).toBe(JSON.stringify({ issuer: 'gui' }))
    expect(child.killed).toBe(false)
  })

  it('ignores stdout chatter before the JSON ready line and tolerates chunk boundaries', async () => {
    const harness = createHarness(() => sessionOk())
    const started = harness.manager.ensureStarted()
    const child = harness.children[0]
    child.pushStdout('[cats] warming up')
    child.stdout.push('{"event":"cats_re')
    child.emitExit(0) // exit before ready line completes -> error
    const failed = await started
    expect(failed.state).toBe('error')
    expect(failed.error).toContain('exited')

    // restart succeeds when a complete ready line arrives split across writes
    const second = harness.manager.ensureStarted()
    const child2 = harness.children[1]
    child2.stdout.push('{"event":"cats_ready",')
    child2.stdout.push('"port":52001}\n')
    const status = await second
    expect(status).toEqual({ state: 'ready', port: 52001, baseUrl: 'http://127.0.0.1:52001' })
  })

  it('proxies GET/POST with Bearer + Origin + X-Cats-CSRF and never leaks tokens to the renderer', async () => {
    const seen: Array<{ url: string; init: RequestInit | undefined }> = []
    const harness = createHarness((url, init) => {
      if (url.endsWith('/api/cats/auth/session')) return sessionOk('tok_secret', 'csrf_secret')
      seen.push({ url, init })
      if ((init?.method ?? 'GET') === 'POST') {
        return jsonResponse(201, { cat: { cat_id: 'cat_1', display_name: 'Mochi' } })
      }
      return jsonResponse(200, { providers: [{ provider: 'deepseek' }], models: [{ model: 'deepseek-chat' }] })
    })
    await startReady(harness)

    const getReq: CatsBridgeRequest = { method: 'GET', path: '/api/cats/models' }
    const getRes = await harness.manager.request(getReq)
    expect(getRes.ok).toBe(true)
    expect(getRes.status).toBe(200)
    expect(getRes.data).toEqual({ providers: [{ provider: 'deepseek' }], models: [{ model: 'deepseek-chat' }] })
    expect(JSON.stringify(getRes)).not.toContain('tok_secret')
    expect(JSON.stringify(getRes)).not.toContain('csrf_secret')
    expect(seen[0].url).toBe('http://127.0.0.1:51999/api/cats/models')
    expect(seen[0].init?.method).toBe('GET')
    expect(headerOf(seen[0].init, 'authorization')).toBe('Bearer tok_secret')
    expect(headerOf(seen[0].init, 'origin')).toBe('http://localhost:5173')
    expect(headerOf(seen[0].init, 'x-cats-csrf')).toBeUndefined()

    const postRes = await harness.manager.request({
      method: 'POST',
      path: '/api/cats',
      body: { display_name: 'Mochi', provider: 'deepseek', model: 'deepseek-chat' },
      headers: {
        authorization: 'Bearer renderer-forged',
        Origin: 'http://evil.example',
        'X-Cats-CSRF': 'forged-csrf',
        'If-Match': 'W/"1"',
      },
    })
    expect(postRes.ok).toBe(true)
    expect(postRes.status).toBe(201)
    expect(postRes.data).toEqual({ cat: { cat_id: 'cat_1', display_name: 'Mochi' } })
    expect(JSON.stringify(postRes)).not.toContain('csrf_secret')
    const postCall = seen[1]
    expect(headerOf(postCall.init, 'authorization')).toBe('Bearer tok_secret')
    expect(headerOf(postCall.init, 'origin')).toBe('http://localhost:5173')
    expect(headerOf(postCall.init, 'x-cats-csrf')).toBe('csrf_secret')
    expect(headerOf(postCall.init, 'content-type')).toBe('application/json')
    expect(headerOf(postCall.init, 'if-match')).toBe('W/"1"')
    expect(postCall.init?.body).toBe(
      JSON.stringify({ display_name: 'Mochi', provider: 'deepseek', model: 'deepseek-chat' })
    )
  })

  it('maps error envelopes and decodes binary responses to base64', async () => {
    const harness = createHarness((url, init) => {
      if (url.endsWith('/api/cats/auth/session')) return sessionOk()
      if (url.endsWith('/api/cats/forbidden')) {
        return jsonResponse(403, { error: { code: 'csrf-invalid', message: 'CSRF token mismatch' }, trace: {} })
      }
      if (url.endsWith('/api/cats/attachment')) {
        const bytes = new Uint8Array([1, 2, 3, 255])
        return new Response(bytes, { status: 200, headers: { 'content-type': 'image/png' } })
      }
      return jsonResponse(500, { error: { code: 'boom', message: 'not used' } })
    })
    await startReady(harness)

    const errRes = await harness.manager.request({ method: 'GET', path: '/api/cats/forbidden' })
    expect(errRes.ok).toBe(false)
    expect(errRes.status).toBe(403)
    expect(errRes.error).toEqual({ code: 'csrf-invalid', message: 'CSRF token mismatch' })

    const blobRes: CatsBridgeResponse = await harness.manager.request({
      method: 'GET',
      path: '/api/cats/attachment',
      responseType: 'blob',
    })
    expect(blobRes.ok).toBe(true)
    expect(blobRes.status).toBe(200)
    expect(blobRes.contentType).toBe('image/png')
    expect(blobRes.base64).toBe(Buffer.from([1, 2, 3, 255]).toString('base64'))
    expect(blobRes.data).toBeUndefined()
  })

  it('forwards PATCH with X-Cats-CSRF + Bearer and preserves If-Match', async () => {
    const seen: FetchCall[] = []
    const harness = createHarness((url, init) => {
      if (url.endsWith('/api/cats/auth/session')) return sessionOk('tok_patch', 'csrf_patch')
      seen.push({ url, init })
      return jsonResponse(200, { cat: { cat_id: 'cat_1', config_version: 2 } })
    })
    await startReady(harness)

    const res = await harness.manager.request({
      method: 'PATCH',
      path: '/api/cats/cat_1',
      headers: { 'If-Match': '1' },
      body: { effort: 'high' },
    })
    expect(res.ok).toBe(true)
    expect(res.status).toBe(200)
    expect(res.data).toEqual({ cat: { cat_id: 'cat_1', config_version: 2 } })
    expect(seen).toHaveLength(1)
    expect(seen[0].url).toBe('http://127.0.0.1:51999/api/cats/cat_1')
    expect(seen[0].init?.method).toBe('PATCH')
    expect(headerOf(seen[0].init, 'authorization')).toBe('Bearer tok_patch')
    expect(headerOf(seen[0].init, 'origin')).toBe('http://localhost:5173')
    expect(headerOf(seen[0].init, 'x-cats-csrf')).toBe('csrf_patch')
    expect(headerOf(seen[0].init, 'if-match')).toBe('1')
    expect(headerOf(seen[0].init, 'content-type')).toBe('application/json')
    expect(seen[0].init?.body).toBe(JSON.stringify({ effort: 'high' }))
  })

  it('propagates a custom origin into the sidecar env and request headers', async () => {
    const harness = createHarness(
      (url, init) => {
        if (url.endsWith('/api/cats/auth/session')) return sessionOk()
        return jsonResponse(200, { ok: true })
      },
      { origin: 'http://localhost:7777' }
    )
    await startReady(harness)
    const spawnOptions = harness.spawnMock.mock.calls[0][2] as unknown as { env: NodeJS.ProcessEnv }
    expect(spawnOptions.env.CATS_ALLOWED_ORIGINS).toBe('http://localhost:7777')
    expect(headerOf(harness.calls[0].init, 'origin')).toBe('http://localhost:7777')

    const res = await harness.manager.request({ method: 'GET', path: '/api/cats/models' })
    expect(res.ok).toBe(true)
    expect(headerOf(harness.calls[1].init, 'origin')).toBe('http://localhost:7777')
  })

  it('stops after a single retry when the replayed request is still 401', async () => {
    let sessionCount = 0
    let protectedCalls = 0
    const harness = createHarness(url => {
      if (url.endsWith('/api/cats/auth/session')) {
        sessionCount += 1
        return sessionOk(`tok_${sessionCount}`, `csrf_${sessionCount}`)
      }
      protectedCalls += 1
      return jsonResponse(401, { error: { code: 'session-invalid', message: 'still unauthorized' } })
    })
    await startReady(harness)
    expect(sessionCount).toBe(1)

    const res = await harness.manager.request({ method: 'GET', path: '/api/cats/models' })
    expect(res.ok).toBe(false)
    expect(res.status).toBe(401)
    expect(res.error).toEqual({ code: 'session-invalid', message: 'still unauthorized' })
    // one original attempt + exactly one replay, one refresh, no loop
    expect(protectedCalls).toBe(2)
    expect(sessionCount).toBe(2)
  })

  it('rejects paths that try to escape /api/cats before hitting the network', async () => {
    const harness = createHarness(() => sessionOk())
    await startReady(harness)

    const badPaths = [
      'http://evil.example/api/cats/models',
      '//evil.example/api/cats',
      '/api/other/models',
      '/api/cats/../admin',
      '/api/cats/%2e%2e/admin',
      '/api/cats\\models',
      '/api/cats/models with space',
      '',
    ]
    for (const path of badPaths) {
      const res = await harness.manager.request({ method: 'GET', path })
      expect(res.ok, path).toBe(false)
      expect(res.status, path).toBe(400)
      expect(res.error?.code, path).toBe('invalid_request')
    }
    const badMethod = await harness.manager.request({ method: 'TRACE' as CatsBridgeRequest['method'], path: '/api/cats/models' })
    expect(badMethod.ok).toBe(false)
    expect(badMethod.status).toBe(400)
    // only the session POST went out
    expect(harness.calls).toHaveLength(1)
  })

  it('refreshes the session once on 401 and retries the request with the new credentials', async () => {
    let sessionCount = 0
    const seenAuth: Array<string | undefined> = []
    const harness = createHarness((url, init) => {
      if (url.endsWith('/api/cats/auth/session')) {
        sessionCount += 1
        return sessionOk(`tok_${sessionCount}`, `csrf_${sessionCount}`)
      }
      seenAuth.push(headerOf(init, 'authorization'))
      if (headerOf(init, 'authorization') === 'Bearer tok_1') {
        return jsonResponse(401, { error: { code: 'session-expired', message: 'expired' } })
      }
      return jsonResponse(200, { ok: true })
    })
    await startReady(harness)

    const res = await harness.manager.request({ method: 'GET', path: '/api/cats/models' })
    expect(res.ok).toBe(true)
    expect(res.data).toEqual({ ok: true })
    expect(sessionCount).toBe(2)
    expect(seenAuth).toEqual(['Bearer tok_1', 'Bearer tok_2'])
  })

  it('fails closed (error state) when the session bootstrap is rejected', async () => {
    const harness = createHarness(() => jsonResponse(403, { error: { code: 'origin-denied', message: 'Origin not allowed' } }))
    const started = harness.manager.ensureStarted()
    const child = harness.children[0]
    child.pushStdout(JSON.stringify({ event: 'cats_ready', port: 51999 }))
    const status = await started
    expect(status.state).toBe('error')
    expect(status.error).toContain('HTTP 403')
    expect(child.killed).toBe(true)
    expect(harness.manager.getStatus().state).toBe('error')
  })

  it('times out startup and kills a silent child', async () => {
    const harness = createHarness(() => sessionOk(), { startupTimeoutMs: 25 })
    const status = await harness.manager.ensureStarted()
    expect(status.state).toBe('error')
    expect(status.error).toContain('timed out')
    expect(harness.children[0].killed).toBe(true)
  })

  it('streams parsed SSE frames to webContents, keeps tokens internal, and stops cleanly', async () => {
    const stream = makeEventStream()
    const harness = createHarness((url, init) => {
      if (url.endsWith('/api/cats/auth/session')) return sessionOk('tok_sse', 'csrf_sse')
      return stream.response()
    })
    await startReady(harness)
    const { sink, events, errors } = makeSseSink()

    const opened = await harness.manager.openSse('sub-1', { catId: 'cat_1', lastEventId: '41' }, sink)
    expect(opened).toEqual({ ok: true })
    const sseCall = harness.calls[harness.calls.length - 1]
    expect(sseCall.url).toBe('http://127.0.0.1:51999/api/cats/events?cat_id=cat_1')
    expect(sseCall.init?.method).toBe('GET')
    expect(headerOf(sseCall.init, 'authorization')).toBe('Bearer tok_sse')
    expect(headerOf(sseCall.init, 'origin')).toBe('http://localhost:5173')
    expect(headerOf(sseCall.init, 'accept')).toBe('text/event-stream')
    expect(headerOf(sseCall.init, 'last-event-id')).toBe('41')

    // comment-only frame is ignored; a frame split across chunks is reassembled
    stream.push(': keep-alive\n\n')
    stream.push('id: 42\nevent: message.created\ndata: {"cat_id":"cat_1",')
    stream.push('"run_id":"run_1"}\n\n')
    await flushAsync()

    expect(events).toHaveLength(1)
    expect(events[0]).toEqual({
      subId: 'sub-1',
      id: '42',
      event: 'message.created',
      data: { cat_id: 'cat_1', run_id: 'run_1' },
    })
    expect(JSON.stringify(events)).not.toContain('tok_sse')

    // non-JSON data falls back to a raw string
    stream.push('event: ping\ndata: heartbeat\n\n')
    await flushAsync()
    expect(events[1]).toEqual({ subId: 'sub-1', event: 'ping', data: 'heartbeat' })

    await harness.manager.closeSse('sub-1')
    expect((sseCall.init?.signal as AbortSignal).aborted).toBe(true)
    await flushAsync()
    expect(errors).toHaveLength(0)
  })

  it('reports a cats_sse_error when the stream ends without closeSse', async () => {
    const stream = makeEventStream()
    const harness = createHarness(url => {
      if (url.endsWith('/api/cats/auth/session')) return sessionOk()
      return stream.response()
    })
    await startReady(harness)
    const { sink, errors } = makeSseSink()

    const opened = await harness.manager.openSse('sub-2', { catId: 'cat_2' }, sink)
    expect(opened.ok).toBe(true)
    stream.close()
    await flushAsync()
    expect(errors).toEqual([{ subId: 'sub-2', error: 'cats_sse_stream_closed' }])
  })

  it('returns ok=false for SSE open errors (missing catId, HTTP 404) without leaking tokens', async () => {
    const harness = createHarness(url => {
      if (url.endsWith('/api/cats/auth/session')) return sessionOk('tok_xyz', 'csrf_xyz')
      return jsonResponse(404, { error: { code: 'cat_not_found', message: 'cat cat_404 does not exist' } })
    })
    await startReady(harness)
    const { sink, errors } = makeSseSink()

    const missing = await harness.manager.openSse('sub-x', {}, sink)
    expect(missing.ok).toBe(false)
    expect(missing.error).toContain('catId')

    const notFound = await harness.manager.openSse('sub-y', { catId: 'cat_404' }, sink)
    expect(notFound.ok).toBe(false)
    expect(notFound.error).toContain('cat cat_404 does not exist')
    expect(JSON.stringify(notFound)).not.toContain('tok_xyz')
    expect(errors).toHaveLength(0)
  })

  it('marks the bridge as error and fails open SSE subscriptions when the child exits', async () => {
    const stream = makeEventStream()
    const harness = createHarness(url => {
      if (url.endsWith('/api/cats/auth/session')) return sessionOk()
      return stream.response()
    })
    const child = await startReady(harness)
    const { sink, errors } = makeSseSink()
    await harness.manager.openSse('sub-3', { catId: 'cat_3' }, sink)

    child.emitExit(1)
    expect(harness.manager.getStatus().state).toBe('error')
    expect(harness.manager.getStatus().error).toContain('code=1')
    expect(errors).toEqual([{ subId: 'sub-3', error: 'cats_sidecar_exited' }])
  })

  it('stop() kills the process tree, aborts SSE subscriptions and returns to stopped', async () => {
    const stream = makeEventStream()
    const harness = createHarness(url => {
      if (url.endsWith('/api/cats/auth/session')) return sessionOk()
      return stream.response()
    })
    await startReady(harness)
    const { sink } = makeSseSink()
    await harness.manager.openSse('sub-stop', { catId: 'cat_9' }, sink)
    const sseCall = harness.calls[harness.calls.length - 1]

    await harness.manager.stop()
    expect(harness.killTreeFn).toHaveBeenCalledWith(4242)
    expect(harness.children[0].killed).toBe(true)
    expect(harness.manager.getStatus()).toEqual({ state: 'stopped' })
    expect((sseCall.init?.signal as AbortSignal).aborted).toBe(true)
  })

  it('strips renderer-supplied internal Feishu WS headers and injects them only from main-process helpers', async () => {
    const seen: FetchCall[] = []
    let sessionCount = 0
    const harness = createHarness((url, init) => {
      if (url.endsWith('/api/cats/auth/session')) {
        sessionCount += 1
        return sessionOk(`tok_${sessionCount}`, `csrf_${sessionCount}`)
      }
      seen.push({ url, init })
      return jsonResponse(200, { connectors: [], status: 'queued' })
    })
    await startReady(harness)

    // Renderer path: every casing variant of the internal header must be dropped.
    const forged = await harness.manager.request({
      method: 'POST',
      path: '/api/cats/cat_1/connectors/feishu/ws-event',
      body: { message_id: 'forged' },
      headers: {
        'X-Cats-Internal-Feishu-Ws': '1',
        'x-cats-internal-feishu-ws': '1',
        'X-CATS-INTERNAL-FEISHU-WS': '1',
        Authorization: 'Bearer renderer-forged',
      },
    })
    expect(forged.ok).toBe(true)
    expect(seen).toHaveLength(1)
    expect(headerOf(seen[0].init, 'x-cats-internal-feishu-ws')).toBeUndefined()
    expect(headerOf(seen[0].init, 'authorization')).toBe('Bearer tok_1')
    expect(headerOf(seen[0].init, 'x-cats-csrf')).toBe('csrf_1')

    // Main-process helpers inject the internal header after buildHeaders.
    const configs = await harness.manager.getFeishuWsConfigs()
    expect(configs.ok).toBe(true)
    expect(seen[1].url).toBe('http://127.0.0.1:51999/api/cats/feishu-ws/configs')
    expect(seen[1].init?.method).toBe('GET')
    expect(headerOf(seen[1].init, 'x-cats-internal-feishu-ws')).toBe('1')
    expect(headerOf(seen[1].init, 'authorization')).toBe('Bearer tok_1')

    const pushed = await harness.manager.pushFeishuWsEvent('cat_1', { message_id: 'm1' })
    expect(pushed.ok).toBe(true)
    expect(seen[2].url).toBe('http://127.0.0.1:51999/api/cats/cat_1/connectors/feishu/ws-event')
    expect(seen[2].init?.method).toBe('POST')
    expect(headerOf(seen[2].init, 'x-cats-internal-feishu-ws')).toBe('1')
    expect(headerOf(seen[2].init, 'authorization')).toBe('Bearer tok_1')
    expect(headerOf(seen[2].init, 'x-cats-csrf')).toBe('csrf_1')
    expect(seen[2].init?.body).toBe(JSON.stringify({ message_id: 'm1' }))
  })

  // -------------------------------------------------------------------------
  // Batch B3: crash backoff / self-healing (catsRestartPolicy.ts)
  // -------------------------------------------------------------------------
  async function flushFakeAsync(turns = 4): Promise<void> {
    for (let i = 0; i < turns; i++) {
      await vi.advanceTimersByTimeAsync(0)
      await Promise.resolve()
    }
  }

  it('auto-restarts the sidecar after an unexpected exit (attempts+1, backoff timer) and clears attempts once stable', async () => {
    vi.useFakeTimers()
    try {
      const harness = createHarness(url => {
        if (url.endsWith('/api/cats/auth/session')) return sessionOk()
        return jsonResponse(200, { ok: true })
      })
      const first = await startReady(harness, 51999)
      const ensureSpy = vi.spyOn(harness.manager, 'ensureStarted')

      first.emitExit(1)

      expect(harness.manager.getStatus().state).toBe('error')
      expect(harness.manager.getStatus().error).toContain('code=1')
      expect(harness.manager.getStatus().error).toContain('attempt 1/5')
      const diag1 = harness.manager.getRestartDiagnostics()
      expect(diag1.attempts).toBe(1)
      expect(diag1.windowStartedAt).not.toBeNull()
      expect(diag1.halted).toBe(false)
      expect(diag1.nextRestartAt).toBe(Date.now() + 1_000)
      expect(harness.spawnMock).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(999)
      expect(ensureSpy).not.toHaveBeenCalled()
      expect(harness.spawnMock).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(1)
      expect(ensureSpy).toHaveBeenCalledTimes(1)
      expect(harness.spawnMock).toHaveBeenCalledTimes(2)
      expect(harness.manager.getStatus().state).toBe('starting')

      const second = harness.children[1]
      second.pushStdout(JSON.stringify({ event: 'cats_ready', port: 52001 }))
      await flushFakeAsync()
      expect(harness.manager.getStatus()).toEqual({
        state: 'ready',
        port: 52001,
        baseUrl: 'http://127.0.0.1:52001',
      })
      // Attempts stay visible until the restarted child has been stable for 60s.
      expect(harness.manager.getRestartDiagnostics().attempts).toBe(1)

      await vi.advanceTimersByTimeAsync(59_999)
      expect(harness.manager.getRestartDiagnostics().attempts).toBe(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(harness.manager.getRestartDiagnostics().attempts).toBe(0)
      expect(harness.manager.getRestartDiagnostics().windowStartedAt).toBeNull()

      await harness.manager.stop()
      expect(harness.manager.getStatus()).toEqual({ state: 'stopped' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('halts auto-restart after maxAttempts crashes in the window and refuses request-driven respawn until the window slides out', async () => {
    vi.useFakeTimers()
    try {
      const harness = createHarness(
        url => {
          if (url.endsWith('/api/cats/auth/session')) return sessionOk()
          return jsonResponse(200, { ok: true })
        },
        { restartPolicy: { maxAttempts: 2, backoffMs: [1_000, 5_000] } }
      )
      const first = await startReady(harness, 51999)
      first.emitExit(1)
      expect(harness.manager.getRestartDiagnostics().attempts).toBe(1)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(harness.spawnMock).toHaveBeenCalledTimes(2)

      const second = harness.children[1]
      second.pushStdout(JSON.stringify({ event: 'cats_ready', port: 52002 }))
      await flushFakeAsync()
      expect(harness.manager.getStatus().state).toBe('ready')
      // Dies 100ms after ready -> still counted inside the same crash window.
      await vi.advanceTimersByTimeAsync(100)
      second.emitExit(1)

      const halted = harness.manager.getStatus()
      expect(halted.state).toBe('error')
      expect(halted.error).toContain('crash loop')
      expect(halted.error).toContain('2/2')
      const diag = harness.manager.getRestartDiagnostics()
      expect(diag.attempts).toBe(2)
      expect(diag.halted).toBe(true)
      expect(diag.nextRestartAt).toBeNull()
      expect(harness.logger.error).toHaveBeenCalled()

      // No timer-driven respawn while halted.
      await vi.advanceTimersByTimeAsync(5 * 60_000)
      expect(harness.spawnMock).toHaveBeenCalledTimes(2)

      // request()/ensureStarted() polling cannot drive an infinite spawn loop.
      const res = await harness.manager.request({ method: 'GET', path: '/api/cats/models' })
      expect(res.ok).toBe(false)
      expect(res.status).toBe(503)
      expect(res.error?.code).toBe('cats_sidecar_unavailable')
      const manual = await harness.manager.ensureStarted()
      expect(manual.state).toBe('error')
      expect(harness.spawnMock).toHaveBeenCalledTimes(2)

      // Once the 10min window slides out, a fresh attempt cycle is allowed.
      await vi.advanceTimersByTimeAsync(5 * 60_000)
      const retry = harness.manager.ensureStarted()
      expect(harness.spawnMock).toHaveBeenCalledTimes(3)
      const third = harness.children[2]
      third.pushStdout(JSON.stringify({ event: 'cats_ready', port: 52003 }))
      await flushFakeAsync()
      expect((await retry).state).toBe('ready')
      expect(harness.manager.getRestartDiagnostics().attempts).toBe(0)
      expect(harness.manager.getRestartDiagnostics().halted).toBe(false)
      await harness.manager.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('stop() and dispose() cancel pending restart timers and never auto-restart after an intentional stop', async () => {
    vi.useFakeTimers()
    try {
      const h1 = createHarness(() => sessionOk())
      const c1 = await startReady(h1)
      c1.emitExit(1)
      expect(h1.manager.getRestartDiagnostics().nextRestartAt).not.toBeNull()
      await h1.manager.stop()
      expect(h1.manager.getRestartDiagnostics()).toMatchObject({
        attempts: 0,
        windowStartedAt: null,
        halted: false,
        nextRestartAt: null,
      })
      await vi.advanceTimersByTimeAsync(10_000)
      expect(h1.spawnMock).toHaveBeenCalledTimes(1)
      expect(h1.manager.getStatus()).toEqual({ state: 'stopped' })

      const h2 = createHarness(() => sessionOk())
      const c2 = await startReady(h2)
      c2.emitExit(1)
      expect(h2.manager.getRestartDiagnostics().nextRestartAt).not.toBeNull()
      await h2.manager.dispose()
      await vi.advanceTimersByTimeAsync(10_000)
      expect(h2.spawnMock).toHaveBeenCalledTimes(1)
      expect(h2.manager.getStatus()).toEqual({ state: 'stopped' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('restarts a child that died while starting and escalates to the 5s second backoff after a quick second crash', async () => {
    vi.useFakeTimers()
    try {
      const harness = createHarness(() => sessionOk())
      const firstStart = harness.manager.ensureStarted()
      const child1 = harness.children[0]
      child1.emitExit(0) // exit before ready -> starting branch also schedules a restart
      const firstStatus = await firstStart
      expect(firstStatus.state).toBe('error')
      expect(firstStatus.error).toContain('code=0')
      expect(harness.manager.getRestartDiagnostics().attempts).toBe(1)
      expect(harness.manager.getStatus().error).toContain('attempt 1/5')

      await vi.advanceTimersByTimeAsync(1_000)
      expect(harness.spawnMock).toHaveBeenCalledTimes(2)
      const child2 = harness.children[1]
      child2.pushStdout(JSON.stringify({ event: 'cats_ready', port: 52010 }))
      await flushFakeAsync()
      expect(harness.manager.getStatus().state).toBe('ready')

      // Quick second crash -> attempt 2 -> 5s backoff, not 1s.
      child2.emitExit(1)
      const diag = harness.manager.getRestartDiagnostics()
      expect(diag.attempts).toBe(2)
      expect(harness.manager.getStatus().error).toContain('5000ms')
      expect(diag.nextRestartAt).toBe(Date.now() + 5_000)
      await vi.advanceTimersByTimeAsync(4_999)
      expect(harness.spawnMock).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(1)
      expect(harness.spawnMock).toHaveBeenCalledTimes(3)

      const child3 = harness.children[2]
      child3.pushStdout(JSON.stringify({ event: 'cats_ready', port: 52011 }))
      await flushFakeAsync()
      expect(harness.manager.getStatus().state).toBe('ready')
      await harness.manager.stop()
    } finally {
      vi.useRealTimers()
    }
  })
})