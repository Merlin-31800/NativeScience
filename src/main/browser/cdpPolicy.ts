import type { CdpTransport } from './cdp'

export interface CdpPolicyOptions {
  readOnly?: boolean
  allowedDomains?: string[]
  onDecision?: (decision: PolicyDecision) => void
}

export interface PolicyDecision {
  url: string
  method: string
  allowed: boolean
  reason?: 'method' | 'domain' | 'malformed'
}

function isHttp(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function hostAllowed(url: string, allowedDomains: string[] | undefined): boolean {
  if (!allowedDomains || allowedDomains.length === 0) return true
  try {
    const host = new URL(url).hostname.toLowerCase()
    return allowedDomains.some((entry) => {
      const domain = entry.toLowerCase().replace(/^\*\./, '')
      return host === domain || host.endsWith(`.${domain}`)
    })
  } catch {
    return false
  }
}

export class CdpPolicy {
  private offEvent: (() => void) | undefined
  private mainFrameId: string | undefined

  constructor(
    private readonly cdp: CdpTransport,
    private readonly options: CdpPolicyOptions = {}
  ) {}

  async start(): Promise<void> {
    try {
      const tree = (await this.cdp.send('Page.getFrameTree')) as any
      const id = tree?.frameTree?.frame?.id
      if (id) this.mainFrameId = String(id)
    } catch {
      // the first Document request identifies the main frame instead
    }
    this.offEvent = this.cdp.onEvent(this.handleEvent)
    await this.cdp.send('Fetch.enable', {
      patterns: [{ urlPattern: '*', requestStage: 'Request' }],
    })
  }

  async stop(): Promise<void> {
    this.offEvent?.()
    this.offEvent = undefined
    this.mainFrameId = undefined
    try {
      await this.cdp.send('Fetch.disable')
    } catch {
      // connection may be gone
    }
  }

  private handleEvent = (method: string, params: any): void => {
    if (method !== 'Fetch.requestPaused') return
    const requestId = params?.requestId
    const url = String(params?.request?.url ?? '')
    const httpMethod = String(params?.request?.method ?? 'GET').toUpperCase()
    const resourceType = String(params?.resourceType ?? '')
    const frameId = String(params?.frameId ?? '')
    const redirected = Boolean(params?.redirectResponse)

    if (!requestId) return

    if (!isHttp(url)) {
      this.decide({ url, method: httpMethod, allowed: true })
      void this.cdp.send('Fetch.continueRequest', { requestId }).catch(() => undefined)
      return
    }

    if (this.options.readOnly !== false && !['GET', 'HEAD'].includes(httpMethod)) {
      this.decide({ url, method: httpMethod, allowed: false, reason: 'method' })
      void this.cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(() => undefined)
      return
    }

    let outsideAllowlist = false
    if (resourceType === 'Document' && frameId && !redirected) {
      // The allowlist records where the page navigates. It must not fail the
      // navigation: login/captcha walls and JS redirects often land on another
      // host, and blocking them leaves the user unable to take over the
      // handoff. Read-only is still enforced on every request above.
      if (!this.mainFrameId) this.mainFrameId = frameId
      if (frameId === this.mainFrameId && !hostAllowed(url, this.options.allowedDomains)) {
        outsideAllowlist = true
        this.decide({ url, method: httpMethod, allowed: false, reason: 'domain' })
      }
    }

    if (!outsideAllowlist) this.decide({ url, method: httpMethod, allowed: true })
    void this.cdp.send('Fetch.continueRequest', { requestId }).catch(() => undefined)
  }

  private decide(decision: PolicyDecision): void {
    this.options.onDecision?.(decision)
  }
}
