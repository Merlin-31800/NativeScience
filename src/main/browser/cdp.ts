import WebSocket from 'ws'

export type CdpEventHandler = (method: string, params: any) => void

export interface CdpTransport {
  send<T = any>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>
  onEvent(listener: CdpEventHandler): () => void
  close(): void
}

export interface CdpTarget {
  id: string
  type: string
  url: string
  title?: string
  webSocketDebuggerUrl?: string
}

export class CdpConnection implements CdpTransport {
  private nextId = 1
  private readonly listeners = new Set<CdpEventHandler>()
  private readonly pending = new Map<
    number,
    { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
  >()

  private constructor(private readonly ws: WebSocket) {
    ws.on('message', (data: WebSocket.RawData) => this.handleMessage(data))
    ws.on('close', () => this.failAll(new Error('CDP connection closed')))
    ws.on('error', (error: Error) => this.failAll(error instanceof Error ? error : new Error(String(error))))
  }

  static open(url: string, timeoutMs = 10_000): Promise<CdpConnection> {
    const ws = new WebSocket(url, { maxPayload: 64 * 1024 * 1024 })
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        try {
          ws.terminate()
        } catch {
          // ignore
        }
        reject(new Error(`CDP connect timeout: ${url}`))
      }, timeoutMs)

      ws.once('open', () => {
        clearTimeout(timer)
        resolve(new CdpConnection(ws))
      })
      ws.once('error', (error: Error) => {
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      })
    })
  }

  onEvent(listener: CdpEventHandler): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  send<T = any>(method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<T> {
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP timeout: ${method}`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.ws.send(JSON.stringify({ id, method, params }))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  close(): void {
    try {
      this.ws.close()
    } catch {
      // ignore
    }
    this.failAll(new Error('CDP connection closed'))
  }

  private handleMessage(raw: WebSocket.RawData): void {
    let message: any
    try {
      message = JSON.parse(raw.toString())
    } catch {
      return
    }
    if (message?.id !== undefined) {
      const entry = this.pending.get(message.id)
      if (!entry) return
      this.pending.delete(message.id)
      clearTimeout(entry.timer)
      if (message.error) entry.reject(new Error(String(message.error.message ?? 'CDP error')))
      else entry.resolve(message.result ?? {})
      return
    }
    if (typeof message?.method === 'string') {
      for (const listener of this.listeners) {
        try {
          listener(message.method, message.params ?? {})
        } catch {
          // a bad listener must not break the connection
        }
      }
    }
  }

  private failAll(error: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.pending.clear()
  }
}

export async function fetchCdpTargets(cdpUrl: string, timeoutMs = 10_000): Promise<CdpTarget[]> {
  const url = new URL('/json/list', cdpUrl).toString()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, { signal: controller.signal })
    if (!response.ok) throw new Error(`CDP /json/list failed: HTTP ${response.status}`)
    return (await response.json()) as CdpTarget[]
  } finally {
    clearTimeout(timer)
  }
}

export function findPageTarget(targets: CdpTarget[]): CdpTarget | undefined {
  return targets.find((target) => target.type === 'page' && Boolean(target.webSocketDebuggerUrl))
}

export async function connectToPage(cdpUrl: string): Promise<{ connection: CdpConnection; target: CdpTarget }> {
  const target = findPageTarget(await fetchCdpTargets(cdpUrl))
  if (!target?.webSocketDebuggerUrl) throw new Error('No page target with a webSocketDebuggerUrl')
  return { connection: await CdpConnection.open(target.webSocketDebuggerUrl), target }
}
