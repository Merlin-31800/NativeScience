import { describe, expect, it } from 'bun:test'
import type { CdpTransport } from '../../src/main/browser/cdp'
import { CdpPolicy } from '../../src/main/browser/cdpPolicy'

class FakeCdp implements CdpTransport {
  sent: Array<{ method: string; params: any }> = []
  private listeners = new Set<(method: string, params: any) => void>()

  async send<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    this.sent.push({ method, params })
    return {} as T
  }

  onEvent(listener: (method: string, params: any) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  close(): void {
    this.listeners.clear()
  }

  emit(method: string, params: any): void {
    for (const listener of this.listeners) listener(method, params)
  }

  methods(): string[] {
    return this.sent.map((entry) => entry.method)
  }
}

function paused(url: string, method: string, requestId = 'r1', resourceType = 'Document', frameId = 'main') {
  return { requestId, request: { url, method }, resourceType, frameId }
}

function redirectedPaused(url: string, requestId = 'r1') {
  return {
    requestId,
    request: { url, method: 'GET' },
    resourceType: 'Document',
    frameId: 'main',
    redirectResponse: { status: 302, url: 'https://allowed.example/' },
  }
}

describe('CdpPolicy', () => {
  it('allows GET/HEAD and blocks mutating methods in read mode', async () => {
    const cdp = new FakeCdp()
    const decisions: any[] = []
    const policy = new CdpPolicy(cdp, { readOnly: true, onDecision: (decision) => decisions.push(decision) })
    await policy.start()
    expect(cdp.methods()).toContain('Fetch.enable')

    cdp.emit('Fetch.requestPaused', paused('https://example.com/a', 'GET'))
    cdp.emit('Fetch.requestPaused', paused('https://example.com/a', 'POST', 'r2'))

    expect(cdp.sent).toContainEqual({ method: 'Fetch.continueRequest', params: { requestId: 'r1' } })
    expect(cdp.sent).toContainEqual({
      method: 'Fetch.failRequest',
      params: { requestId: 'r2', errorReason: 'BlockedByClient' },
    })
    expect(decisions[1]).toMatchObject({ allowed: false, reason: 'method' })

    await policy.stop()
    expect(cdp.methods()).toContain('Fetch.disable')
  })

  it('records hosts outside the allowlist without breaking the navigation', async () => {
    const cdp = new FakeCdp()
    const decisions: any[] = []
    const policy = new CdpPolicy(cdp, {
      allowedDomains: ['example.com'],
      onDecision: (decision) => decisions.push(decision),
    })
    await policy.start()

    cdp.emit('Fetch.requestPaused', paused('https://example.com/ok', 'GET', 'r1'))
    cdp.emit('Fetch.requestPaused', paused('https://evil.test/no', 'GET', 'r2'))

    // A blocked top-frame navigation would leave login/captcha redirects blank.
    expect(cdp.sent).toContainEqual({ method: 'Fetch.continueRequest', params: { requestId: 'r1' } })
    expect(cdp.sent).toContainEqual({ method: 'Fetch.continueRequest', params: { requestId: 'r2' } })
    expect(decisions.at(-1)).toMatchObject({ url: 'https://evil.test/no', allowed: false, reason: 'domain' })
  })

  it('lets the allowed page load its own assets and iframes from other hosts', async () => {
    const cdp = new FakeCdp()
    const policy = new CdpPolicy(cdp, { allowedDomains: ['search.bilibili.com'] })
    await policy.start()

    cdp.emit('Fetch.requestPaused', paused('https://search.bilibili.com/all?keyword=x', 'GET', 'main'))
    cdp.emit(
      'Fetch.requestPaused',
      paused('https://s1.hdslb.com/bfs/static/app.js', 'GET', 'asset', 'Script', 'main'),
    )
    cdp.emit(
      'Fetch.requestPaused',
      paused('https://s1.hdslb.com/bfs/seed/iframe.html', 'GET', 'frame', 'Document', 'subframe'),
    )

    expect(cdp.sent).toContainEqual({ method: 'Fetch.continueRequest', params: { requestId: 'main' } })
    expect(cdp.sent).toContainEqual({ method: 'Fetch.continueRequest', params: { requestId: 'asset' } })
    expect(cdp.sent).toContainEqual({ method: 'Fetch.continueRequest', params: { requestId: 'frame' } })
  })

  it('lets a site redirect to its login or captcha wall', async () => {
    const cdp = new FakeCdp()
    const policy = new CdpPolicy(cdp, { allowedDomains: ['movie.douban.com'] })
    await policy.start()

    cdp.emit('Fetch.requestPaused', paused('https://movie.douban.com/subject/1', 'GET', 'main'))
    cdp.emit('Fetch.requestPaused', redirectedPaused('https://sec.douban.com/c?r=x', 'wall'))

    // A blocked redirect would leave the user unable to finish the handoff.
    expect(cdp.sent).toContainEqual({ method: 'Fetch.continueRequest', params: { requestId: 'main' } })
    expect(cdp.sent).toContainEqual({ method: 'Fetch.continueRequest', params: { requestId: 'wall' } })
  })

  it('allows non-http URLs such as data:', async () => {
    const cdp = new FakeCdp()
    const policy = new CdpPolicy(cdp, { readOnly: true })
    await policy.start()
    cdp.emit('Fetch.requestPaused', paused('data:text/html,hello', 'GET', 'r1'))
    expect(cdp.sent).toContainEqual({ method: 'Fetch.continueRequest', params: { requestId: 'r1' } })
  })
})
