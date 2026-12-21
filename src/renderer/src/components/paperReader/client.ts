import type {
  PaperAPI,
  PaperProgress,
  PaperRequest,
  PaperResults,
  RequestFor,
  Snapshot,
  Envelope,
} from '@shared/paperReader'
export type Doc = PaperResults['open']
type Op = keyof PaperResults
type Args<K extends Op> = Omit<RequestFor<K>, keyof Envelope | 'handle' | 'op'>
export const id = () => crypto.randomUUID()
export function message(e: unknown) {
  return e instanceof ReaderError ? e.message : '本地阅读服务不可用，请重新打开'
}
export class ReaderError extends Error {
  constructor(
    public code: string,
    text: string,
    public currentRev?: number,
  ) {
    super(text)
  }
}
export function matches(doc: Doc, s: Snapshot) {
  return (
    s.revision === doc.revision &&
    s.sha256 === doc.sha256 &&
    s.workspaceId === doc.workspaceId &&
    s.libraryId === doc.libraryId &&
    s.fragments.length > 0
  )
}
const start = { generation: 0, revision: '' }
function scope({ handle, generation, revision }: Doc) {
  return { handle, generation, revision }
}
export class Client {
  private active = new Map<string, { cancel: () => void; progress?: (p: PaperProgress) => void }>()
  private unsubscribe: () => void
  private closed = false
  private grant?: string
  doc?: Doc
  constructor(
    private api: PaperAPI,
    private invalidate: (msg: string) => void,
  ) {
    this.unsubscribe = api.onProgress((p) => this.active.get(p.requestId)?.progress?.(p))
  }
  async open(entry: string, password?: string) {
    this.grant ??= (await this.run('authorize', { entry })).grant
    this.doc = await this.run('open', { grant: this.grant, password })
    return this.doc
  }
  async run<K extends Exclude<Op, 'close' | 'cancel'>>(
    op: K,
    args: Args<K>,
    signal?: AbortSignal,
    onProgress?: (p: PaperProgress) => void,
  ): Promise<PaperResults[K]> {
    const cancelled = new ReaderError('CANCELLED', '操作已取消')
    if (this.closed || signal?.aborted) throw cancelled
    const identity = this.doc ? scope(this.doc) : start
    const requestId = id(),
      req = { ...identity, version: 1 as const, requestId }
    const cancel = () => {
      void this.api
        .invoke({ ...identity, version: 1, op: 'cancel', requestId: id(), target: requestId })
        .catch(() => {})
    }
    const valid = (r: Envelope) =>
      r.requestId === requestId &&
      r.version === 1 &&
      r.generation === identity.generation &&
      r.revision === identity.revision
    let last = -1
    this.active.set(requestId, {
      cancel,
      progress: (p) => {
        if (valid(p) && !signal?.aborted && p.done > last) {
          last = p.done
          onProgress?.(p)
        }
      },
    })
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      const result = await this.api.invoke({ ...req, op, ...args } as unknown as PaperRequest)
      if (this.closed || signal?.aborted) {
        if (op === 'open' && result.ok) this.release(result.result as Doc)
        throw cancelled
      }
      if (!valid(result)) throw new ReaderError('INVALID', '请求身份不一致，请重新打开')
      if (!result.ok) {
        const { code, message, currentRev } = result.error
        if (this.doc && ['EXPIRED', 'CHANGED', 'DENIED'].includes(code)) this.invalidate(message)
        throw new ReaderError(code, message, currentRev)
      }
      return result.result as PaperResults[K]
    } finally {
      this.active.delete(requestId)
      signal?.removeEventListener('abort', cancel)
    }
  }
  private release(doc: Doc) {
    void this.api.invoke({ ...scope(doc), version: 1, requestId: id(), op: 'close' }).catch(() => {})
  }
  close() {
    if (this.closed) return
    this.closed = true
    this.unsubscribe()
    this.active.forEach((t) => t.cancel())
    this.active.clear()
    if (this.doc) this.release(this.doc)
  }
}

// Summary and thumbnail requests can evict a displayed page from the service's
// 32-layout cache. Refill missing layouts once, never trust renderer text.
export async function freezeParts(client: Client, parts: RequestFor<'freeze'>['parts'], signal: AbortSignal) {
  const pages = new Set<number>()
  for (const p of parts) {
    if (p.kind === 'range') {
      const a = Math.min(p.from.page0, p.to.page0),
        b = Math.max(p.from.page0, p.to.page0)
      for (let n = a; n <= b; n++) pages.add(n)
    } else pages.add(p.page0)
  }
  if (parts.length > 64 || pages.size > 32) throw new ReaderError('LIMIT', '请分次选择，每次最多 32 页、64 个范围')
  const send = () => client.run('freeze', { parts, separator: '\n' }, signal)
  try {
    return await send()
  } catch (e) {
    if (!(e instanceof ReaderError && e.code === 'NOT_READY') || signal.aborted) throw e
    for (const page0 of pages) await client.run('getPage', { page0, scale: 0.25, rotation: 0 }, signal)
    return send()
  }
}
